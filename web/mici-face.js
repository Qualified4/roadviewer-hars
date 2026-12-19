// The mici face on a Canvas2D. No bundler: `import { loadMiciFace } from './mici-face.js'`.
const FONTS = [
  size => `800 ${size}px Inter, "Pretendard Variable", sans-serif`,
  size => `700 ${size}px "Pretendard Variable", sans-serif`,
  size => `600 ${size}px "Pretendard Variable", sans-serif`,
];
// A worker has its own FontFaceSet and cannot see the page's @font-face rules.
// Load before the first measureText; a missing font should still allow playback.
export async function prepareFaceFonts() {
  if (globalThis.document) {
    await Promise.allSettled(FONTS.map(font => document.fonts.load(font(16), '0가')));
  } else if (globalThis.fonts && globalThis.FontFace) {
    const load = async (family, file, weight) => {
      const url = new URL('./fonts/' + file, import.meta.url);
      const face = new FontFace(family, `url("${url}")`, { weight });
      fonts.add(await face.load());
    };
    await Promise.allSettled([
      load('Inter', 'inter-latin-wght-normal.woff2', '100 900'),
      load('Pretendard Variable', 'PretendardVariable-1.3.9.woff2?v=1.3.9', '45 920'),
    ]);
  }
}

const RAD = Math.PI / 180;
const css = c => `rgba(${c & 255},${(c >>> 8) & 255},${(c >>> 16) & 255},${(c >>> 24) / 255})`;
const surface = (w, h) => {
  const canvas = globalThis.OffscreenCanvas ? new OffscreenCanvas(w, h) : document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas.getContext('2d');
};

/** Compiles the module once; every `new MiciFace(module, canvas)` is an independent face. */
export async function loadMiciFace(url = new URL('./mici_face.wasm', import.meta.url)) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`mici face: ${response.status} ${url}`);
  // compileStreaming insists on the MIME type application/wasm; bytes always work
  return WebAssembly.compile(await response.arrayBuffer());
}

export class MiciFace {
  #x; #ctx; #wasm; #face; #textures = new Map(); #tinted = new Map(); #next = 1;
  #scratch = surface(64, 64);
  #decoder = new TextDecoder();
  #encoder = new TextEncoder();

  constructor(module, canvas) {
    this.#ctx = canvas.getContext('2d');
    this.#wasm = new WebAssembly.Instance(module, { canvas: this.#imports() });
    this.#x = this.#wasm.exports;
    this.#face = this.#x.face_new();
  }

  /** Steps to `now` (logMonoTime in seconds) with one `Signals` object; returns the scene number. */
  step(now, signals) {
    // src/face.rs keeps the original log codes. The engine dropped Jetlink (4)
    // and moved camera failure from 5 to 4. Use its generic fallback for Jetlink.
    if (signals.device_reason === 4 || signals.device_reason === 5) {
      signals = { ...signals, device_reason: signals.device_reason === 5 ? 4 : 255 };
    }
    const bytes = this.#encoder.encode(JSON.stringify(signals));
    const at = this.#x.face_json(this.#face, bytes.length);
    new Uint8Array(this.#x.memory.buffer, at, bytes.length).set(bytes);
    const scene = this.#x.face_step(this.#face, now);
    if (scene < 0) throw new Error('mici face: not a Signals object');
    return scene;
  }

  /** Draws the face into `rect` (canvas pixels). Clear the canvas yourself when it is yours alone. */
  render({ x, y, width, height }, transparentBg = true) {
    const { canvas } = this.#ctx;
    this.#ctx.save();
    this.#ctx.setTransform(1, 0, 0, 1, 0, 0);
    try {
      const calls = this.#x.face_render(
        this.#face, x, y, width, height, canvas.width, canvas.height, transparentBg);
      if (calls < 0) throw new Error('mici face: drawing failed');
      return calls;
    } finally {
      this.#ctx.restore();
    }
  }

  /** After a seek or for another drive. */
  restart() { this.#x.face_restart(this.#face); }

  free() {
    if (this.#face) this.#x.face_free(this.#face);
    this.#face = 0;
  }

  #buffer(w, h) {
    const s = this.#scratch;
    if (s.canvas.width < w || s.canvas.height < h) {
      s.canvas.width = Math.max(s.canvas.width, w);
      s.canvas.height = Math.max(s.canvas.height, h);
    }
    return s;
  }

  // A frame draws the same few masks many times over in one colour. Few colours are live at once; a fade makes new ones.
  #tint(id, texture, sx, sy, sw, sh, tint) {
    const key = [id, sx, sy, sw, sh, tint & 0xffffff].join();
    let canvas = this.#tinted.get(key);
    if (!canvas) {
      if (this.#tinted.size >= 16) this.#tinted.delete(this.#tinted.keys().next().value);
      const s = surface(Math.ceil(sw), Math.ceil(sh));
      s.drawImage(texture, sx, sy, sw, sh, 0, 0, sw, sh);
      s.globalCompositeOperation = 'source-in';
      s.fillStyle = css(tint | 0xff000000);
      s.fillRect(0, 0, s.canvas.width, s.canvas.height);
      this.#tinted.set(key, canvas = s.canvas);
    }
    return canvas;
  }

  #imports() {
    const ctx = this.#ctx;
    const memory = () => this.#x.memory.buffer;
    const string = (at, len) => this.#decoder.decode(new Uint8Array(memory(), at, len));
    const rounded = (x, y, w, h, r) => {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, Math.max(0, r));
    };
    return {
      measure(font, at, len, size) {
        ctx.font = FONTS[font](size);
        return ctx.measureText(string(at, len)).width;
      },
      text(font, at, len, x, y, size, color) {
        ctx.font = FONTS[font](size);
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        ctx.fillStyle = css(color);
        ctx.fillText(string(at, len), x, y + size / 2);
      },
      rounded(x, y, w, h, roundness, color) {
        rounded(x, y, w, h, roundness * Math.min(w, h) / 2);
        ctx.fillStyle = css(color);
        ctx.fill();
      },
      // the stroke lies outside the rectangle
      outline(x, y, w, h, roundness, thick, color) {
        const t = thick / 2;
        rounded(x - t, y - t, w + thick, h + thick, roundness * Math.min(w, h) / 2 + t);
        ctx.lineWidth = thick;
        ctx.strokeStyle = css(color);
        ctx.stroke();
      },
      circle(x, y, r, color) {
        ctx.beginPath();
        ctx.arc(x, y, Math.max(0, r), 0, 2 * Math.PI);
        ctx.fillStyle = css(color);
        ctx.fill();
      },
      line(x0, y0, x1, y1, thick, color) {
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.lineWidth = thick;
        ctx.lineCap = 'butt';
        ctx.strokeStyle = css(color);
        ctx.stroke();
      },
      ring(x, y, inner, outer, start, end, color) {
        ctx.beginPath();
        ctx.arc(x, y, Math.max(0, (inner + outer) / 2), start * RAD, end * RAD);
        ctx.lineWidth = outer - inner;
        ctx.lineCap = 'butt';
        ctx.strokeStyle = css(color);
        ctx.stroke();
      },
      // One outline, down one side of the strip and back up the other: no seams between triangles.
      strip(at, count, color) {
        const p = new Float32Array(memory(), at, count * 2);
        ctx.beginPath();
        ctx.moveTo(p[0], p[1]);
        for (let i = 2; i < count; i += 2) ctx.lineTo(p[2 * i], p[2 * i + 1]);
        for (let i = count - 1 - (count % 2); i > 0; i -= 2) ctx.lineTo(p[2 * i], p[2 * i + 1]);
        ctx.closePath();
        ctx.fillStyle = css(color);
        ctx.fill();
      },
      pixels: (at, w, h, x, y) => {
        const s = this.#buffer(w, h);
        s.putImageData(new ImageData(new Uint8ClampedArray(memory(), at, w * h * 4), w, h), 0, 0);
        ctx.drawImage(s.canvas, 0, 0, w, h, x, y, w, h);
      },
      upload: (at, w, h) => {
        const s = surface(w, h);
        s.putImageData(new ImageData(new Uint8ClampedArray(memory(), at, w * h * 4), w, h), 0, 0);
        this.#textures.set(this.#next, s.canvas);
        return this.#next++;
      },
      release: id => { this.#textures.delete(id); },
      image: (id, sx, sy, sw, sh, dx, dy, dw, dh, ox, oy, degrees, tint) => {
        const texture = this.#textures.get(id);
        if (!texture || sw <= 0 || sh <= 0) return;
        ctx.save();
        ctx.translate(dx, dy);
        ctx.rotate(degrees * RAD);
        ctx.globalAlpha = (tint >>> 24) / 255;
        ctx.imageSmoothingQuality = 'high';
        if ((tint & 0xffffff) === 0xffffff) {
          ctx.drawImage(texture, sx, sy, sw, sh, -ox, -oy, dw, dh);
        } else {
          // the masks are white: their alpha, in the tint's colour
          ctx.drawImage(this.#tint(id, texture, sx, sy, sw, sh, tint), 0, 0, sw, sh, -ox, -oy, dw, dh);
        }
        ctx.restore();
      },
      turn(x, y, degrees) {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(degrees * RAD);
        ctx.translate(-x, -y);
      },
      unturn() { ctx.restore(); },
    };
  }
}
