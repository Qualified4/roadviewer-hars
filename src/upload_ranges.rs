//! Which bytes of one parallel upload file are stored, and which ones a PUT is writing now.
use std::{
    io::{Read, Write},
    path::Path,
};

/// How far past the first gap a chunk may end. Bounds the holes in a file.
pub const WINDOW: u64 = 64 * 1024 * 1024;
/// Smallest chunk that does not reach the end of its file. Bounds the number of ranges.
pub const MIN_CHUNK: u64 = 64 * 1024;
/// The stored prefix, one range per smallest chunk and one-byte gap in the window, and a short tail.
pub const MAX_RANGES: usize = (WINDOW / (MIN_CHUNK + 1)) as usize + 3;
/// `MAX_RANGES` rows of two ten-digit offsets (files are at most 2 GiB) with their punctuation.
const MAX_RECORD: u64 = MAX_RANGES as u64 * 24 + 2;

/// Sorted `[start, end)` rows that neither overlap nor touch.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Ranges(Vec<(u64, u64)>);

impl Ranges {
    /// Rows this server could have recorded for a file of `size` bytes; anything else is `None`.
    fn parse(rows: Vec<(u64, u64)>, size: u64) -> Option<Self> {
        let ordered = rows.iter().all(|(start, end)| start < end && *end <= size)
            && rows.windows(2).all(|w| w[0].1 < w[1].0);
        let ranges = Self(rows);
        let last = ranges.0.last().map_or(0, |r| r.1);
        (ordered && ranges.0.len() <= MAX_RANGES && last <= ranges.prefix().saturating_add(WINDOW))
            .then_some(ranges)
    }
    pub fn insert(&mut self, mut start: u64, mut end: u64) {
        let first = self.0.partition_point(|r| r.1 < start);
        let last = self.0.partition_point(|r| r.0 <= end);
        if first < last {
            start = start.min(self.0[first].0);
            end = end.max(self.0[last - 1].1);
        }
        self.0.splice(first..last, [(start, end)]);
    }
    /// The parts of `[start, end)` that are not stored.
    pub fn missing(&self, start: u64, end: u64) -> Vec<(u64, u64)> {
        let mut gaps = Vec::new();
        let mut at = start;
        for &(from, to) in &self.0[self.0.partition_point(|r| r.1 <= start)..] {
            if from >= end {
                break;
            }
            if at < from {
                gaps.push((at, from));
            }
            at = to;
        }
        if at < end {
            gaps.push((at, end));
        }
        gaps
    }
    /// The end of the stored bytes that start at 0.
    pub fn prefix(&self) -> u64 {
        self.0.first().filter(|r| r.0 == 0).map_or(0, |r| r.1)
    }
    pub fn total(&self) -> u64 {
        self.0.iter().map(|r| r.1 - r.0).sum()
    }
    pub fn rows(&self) -> &[(u64, u64)] {
        &self.0
    }
    fn clip(&mut self, len: u64) {
        self.0.retain_mut(|r| {
            r.1 = r.1.min(len);
            r.0 < r.1
        });
    }

    /// Replaces the record. Like the chunk data it is not synced: it survives a killed process, and after a
    /// power loss the length check at startup and the whole-file digest at finish decide.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let temp = path.with_extension(format!("{}.tmp", crate::store::id()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let outcome = options
            .open(&temp)
            .and_then(|mut file| {
                file.write_all(&serde_json::to_vec(&self.0)?)?;
                file.flush()
            })
            .and_then(|()| std::fs::rename(&temp, path));
        if outcome.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        outcome
    }

    /// The record of a file whose data is `len` bytes long. An absent, oversized or damaged record is `None`
    /// (the file is received again); a record that cannot be read is an error.
    pub fn load(path: &Path, size: u64, len: u64) -> std::io::Result<Option<Self>> {
        let file = match std::fs::File::open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let mut bytes = Vec::new();
        file.take(MAX_RECORD + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_RECORD || len > size {
            return Ok(None);
        }
        let Some(mut ranges) = serde_json::from_slice(&bytes)
            .ok()
            .and_then(|rows| Self::parse(rows, size))
        else {
            return Ok(None);
        };
        if ranges.0.last().is_some_and(|r| r.1 > len) {
            ranges.clip(len);
            // Otherwise the lost rows would count again once an unfinished chunk has made the file longer.
            ranges.save(path)?;
        }
        Ok(Some(ranges))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// Another PUT is writing some of the same bytes.
    Busy,
    OutsideWindow,
}

/// One file of a parallel upload. Stored bytes never change, and each missing byte has one writer.
#[derive(Debug, Default)]
pub struct Part {
    pub done: Ranges,
    writing: Vec<(u64, u64)>,
}
impl Part {
    pub fn new(done: Ranges) -> Self {
        Self {
            done,
            writing: Vec::new(),
        }
    }
    /// Claims the missing parts of a chunk for its PUT. A chunk that is stored already claims nothing and is
    /// only compared, wherever the window is.
    pub fn claim(&mut self, start: u64, end: u64) -> Result<Vec<(u64, u64)>, Refused> {
        let missing = self.done.missing(start, end);
        if missing.is_empty() {
            return Ok(missing);
        }
        if end > self.done.prefix().saturating_add(WINDOW) {
            return Err(Refused::OutsideWindow);
        }
        if missing
            .iter()
            .any(|m| self.writing.iter().any(|w| m.0 < w.1 && w.0 < m.1))
        {
            return Err(Refused::Busy);
        }
        self.writing.extend_from_slice(&missing);
        Ok(missing)
    }
    pub fn release(&mut self, claimed: &[(u64, u64)]) {
        self.writing.retain(|w| !claimed.contains(w));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ranges(rows: &[(u64, u64)]) -> Ranges {
        let mut ranges = Ranges::default();
        for &(start, end) in rows {
            ranges.insert(start, end);
        }
        ranges
    }

    #[test]
    fn ranges_match_a_bitmap() {
        const SIZE: usize = 48;
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = |limit: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % limit
        };
        for _ in 0..500 {
            let mut set = Ranges::default();
            let mut bits = [false; SIZE];
            for _ in 0..12 {
                let start = next(SIZE as u64);
                let end = start + 1 + next(SIZE as u64 - start);
                let missing = set.missing(start, end);
                let mut expected = Vec::new();
                for at in start..end {
                    if !bits[at as usize] {
                        match expected.last_mut() {
                            Some((_, to)) if *to == at => *to += 1,
                            _ => expected.push((at, at + 1)),
                        }
                    }
                }
                assert_eq!(missing, expected);
                set.insert(start, end);
                bits[start as usize..end as usize].fill(true);
                assert!(Ranges::parse(set.rows().to_vec(), SIZE as u64).is_some());
                assert_eq!(set.total(), bits.iter().filter(|b| **b).count() as u64);
                assert_eq!(set.prefix(), bits.iter().take_while(|b| **b).count() as u64);
            }
        }
    }

    #[test]
    fn only_rows_the_server_could_write_are_accepted() {
        let parse = |rows: &[(u64, u64)]| Ranges::parse(rows.to_vec(), 1 << 31);
        assert!(parse(&[]).is_some());
        assert!(parse(&[(0, 5), (6, 9)]).is_some());
        for rows in [
            &[(5, 5)][..],
            &[(6, 5)],
            &[(0, (1 << 31) + 1)],
            &[(0, 5), (5, 9)],
            &[(0, 5), (4, 9)],
            &[(6, 9), (0, 5)],
            &[(0, 5), (6, 6 + WINDOW)],
        ] {
            assert_eq!(parse(rows), None, "{rows:?}");
        }
        assert!(parse(&[(u64::MAX - 1, u64::MAX)]).is_none());
        let many = (0..=MAX_RANGES as u64)
            .map(|i| (i * 2, i * 2 + 1))
            .collect::<Vec<_>>();
        assert!(parse(&many).is_none());
    }

    #[test]
    fn the_most_fragmented_upload_fits_the_record_and_loads_again() {
        let size = 2u64 << 30;
        let base = size - WINDOW - MIN_CHUNK;
        let mut part = Part::default();
        part.done.insert(0, base);
        let mut at = base + 1;
        while part.claim(at, at + MIN_CHUNK).is_ok() {
            part.done.insert(at, at + MIN_CHUNK);
            at += MIN_CHUNK + 1;
        }
        assert!(part.done.rows().len() > 1000);
        assert!(part.done.rows().len() < MAX_RANGES);
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("0.ranges");
        part.done.save(&path).unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() <= MAX_RECORD);
        assert_eq!(Ranges::load(&path, size, size).unwrap(), Some(part.done));
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_damaged_record_is_dropped_and_an_unreadable_one_is_an_error() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("0.ranges");
        assert_eq!(Ranges::load(&path, 100, 100).unwrap(), None);
        let huge = format!("[{}[0,1]]", "[0,1],".repeat(1 << 20));
        for text in [
            "",
            "[[0,",
            "{}",
            "[[0,101]]",
            "[[-1,5]]",
            "[[0,1,2]]",
            &huge,
        ] {
            std::fs::write(&path, text).unwrap();
            assert_eq!(Ranges::load(&path, 100, 100).unwrap(), None);
        }
        std::fs::write(&path, "[[0,40],[50,90]]").unwrap();
        let loaded = |len| Ranges::load(&path, 100, len).unwrap();
        assert_eq!(loaded(100), Some(ranges(&[(0, 40), (50, 90)])));
        assert_eq!(loaded(60), Some(ranges(&[(0, 40), (50, 60)])));
        assert_eq!(
            loaded(100),
            Some(ranges(&[(0, 40), (50, 60)])),
            "bytes lost once stay lost when the file grows again"
        );
        assert_eq!(loaded(50), Some(ranges(&[(0, 40)])));
        assert_eq!(loaded(101), None, "data longer than the declared file");
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(Ranges::load(&path, 100, 100).is_err());
    }

    #[test]
    fn a_byte_has_one_writer_and_stored_bytes_none() {
        let mut part = Part::default();
        part.done.insert(0, 10);
        part.done.insert(20, 30);
        assert_eq!(part.claim(5, 40), Ok(vec![(10, 20), (30, 40)]));
        assert_eq!(part.claim(15, 25), Err(Refused::Busy));
        assert_eq!(part.claim(0, 10), Ok(vec![]));
        assert_eq!(part.claim(25, 30), Ok(vec![]), "stored bytes are compared");
        assert_eq!(part.claim(40, 50), Ok(vec![(40, 50)]));
        part.release(&[(10, 20), (30, 40)]);
        assert_eq!(part.claim(15, 25), Ok(vec![(15, 20)]));
        assert_eq!(part.claim(45, 60), Err(Refused::Busy));
        assert_eq!(part.claim(50, 11 + WINDOW), Err(Refused::OutsideWindow));
        assert_eq!(part.claim(50, u64::MAX), Err(Refused::OutsideWindow));
        assert_eq!(part.claim(50, 10 + WINDOW), Ok(vec![(50, 10 + WINDOW)]));
    }
}
