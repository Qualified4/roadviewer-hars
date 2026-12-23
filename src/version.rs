//! The version this server runs as.
use anyhow::{Result, bail, ensure};
use regex::Regex;
use std::{env::VarError, sync::LazyLock};

/// The version scripts/normalize_deps_manifest.py writes into the image build's manifests.
const NORMALIZED: &str = "0.0.0";
/// The release version format of scripts/check_release.py.
const FORMAT: &str =
    r"\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(alpha|beta|rc)\.[1-9][0-9]*)?\z";

static VERSION: LazyLock<Result<String>> =
    LazyLock::new(|| resolve(std::env::var("HARS_VERSION"), env!("CARGO_PKG_VERSION")));

fn resolve(configured: std::result::Result<String, VarError>, package: &str) -> Result<String> {
    let version = match configured {
        Ok(version) => version,
        Err(VarError::NotPresent) => {
            ensure!(
                package != NORMALIZED,
                "HARS_VERSION is not set, and this executable was built without a version of its own"
            );
            return Ok(package.to_owned());
        }
        Err(VarError::NotUnicode(_)) => bail!("HARS_VERSION is not valid Unicode"),
    };
    ensure!(
        version != NORMALIZED && Regex::new(FORMAT)?.is_match(&version),
        "HARS_VERSION {version:?} is not a release version"
    );
    Ok(version)
}

/// Versioned assets are cached for a year, so a server that does not know its version must not start.
pub fn check_app_version() -> Result<()> {
    match &*VERSION {
        Ok(_) => Ok(()),
        Err(error) => bail!("cannot start: {error}"),
    }
}

/// The image sets `HARS_VERSION`, so a version bump does not rebuild the executable; a development build runs as its
/// package version.
pub fn app_version() -> &'static str {
    VERSION
        .as_ref()
        .expect("main checks the version before it opens the app")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unset_version_is_the_package_version_unless_the_build_was_normalized() {
        assert_eq!(
            resolve(Err(VarError::NotPresent), "2.8.29").unwrap(),
            "2.8.29"
        );
        assert!(resolve(Err(VarError::NotPresent), "0.0.0").is_err());
    }

    #[test]
    fn a_configured_version_must_be_a_release_version() {
        for version in ["2.8.30", "10.0.0", "2.0.0-alpha.1", "2.0.0-rc.12"] {
            assert_eq!(resolve(Ok(version.into()), "0.0.0").unwrap(), version);
        }
        for version in [
            "",
            " ",
            "\t",
            " 2.8.30",
            "2.8.30 ",
            "2.8.30\n",
            "0.0.0",
            "2.8",
            "2.8.30.1",
            "02.8.30",
            "v2.8.30",
            "2.8.30-rc.0",
            "2.8.30-dev.1",
            "2.8.30+1",
            "２.8.30",
            "2.8.30\"><script>",
        ] {
            assert!(
                resolve(Ok(version.into()), "2.8.29").is_err(),
                "{version:?}"
            );
        }
    }
}
