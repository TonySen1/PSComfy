const fs = require('fs')
const path = require('path')
const { encode } = require('fast-png')

process.chdir(path.join(__dirname, '..'))
const out = 'uxp/'

function makeIcon(size, rgb) {
  const data = new Uint8Array(size * size * 4)
  const s = size / 23, m = 2.5 * s, r = 3.5 * s, stroke = 1.6 * s, cx = (size - 1) / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.max(Math.abs(x - cx) - (cx - m - r), 0)
      const dy = Math.max(Math.abs(y - cx) - (cx - m - r), 0)
      const dist = Math.hypot(dx, dy) - r
      const box = Math.max(0, Math.min(1, 1 - Math.abs(dist) / stroke))
      const d = Math.abs(x - cx) + Math.abs(y - cx)
      const gem = Math.max(0, Math.min(1, (5.2 * s - d) / 1.2))
      const a = Math.round(Math.max(box, gem) * 255)
      if (!a) continue
      const i = (y * size + x) * 4
      data[i] = rgb[0]; data[i + 1] = rgb[1]; data[i + 2] = rgb[2]; data[i + 3] = a
    }
  }
  return encode({ width: size, height: size, channels: 4, depth: 8, data })
}

function makeIcoImage(size) {
  const data = new Uint8Array(size * size * 4)
  const s = size / 32
  const cx = (size - 1) / 2
  const bgR = 5.5 * s
  const bgHalf = cx - 1.2 * s
  const frameHalf = 8.5 * s
  const frameR = 2.0 * s
  const frameStroke = Math.max(1.2, 1.8 * s)
  const starR = 4.2 * s

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.abs(x - cx)
      const dy = Math.abs(y - cx)
      // Rounded background #1f2633
      const bdx = Math.max(dx - (bgHalf - bgR), 0)
      const bdy = Math.max(dy - (bgHalf - bgR), 0)
      const bgCov = Math.max(0, Math.min(1, 0.7 - (Math.hypot(bdx, bdy) - bgR)))
      if (bgCov <= 0) continue

      let r = 31, g = 38, b = 51
      // Frame #2d88f3
      const fdx = Math.max(dx - (frameHalf - frameR), 0)
      const fdy = Math.max(dy - (frameHalf - frameR), 0)
      const fDist = Math.abs(Math.hypot(fdx, fdy) - frameR)
      const fCov = Math.max(0, Math.min(1, 1 - fDist / frameStroke))
      if (fCov > 0) {
        r = Math.round(r * (1 - fCov) + 45 * fCov)
        g = Math.round(g * (1 - fCov) + 136 * fCov)
        b = Math.round(b * (1 - fCov) + 243 * fCov)
      }
      // Center white diamond star
      const sDist = dx + dy - starR
      const sCov = Math.max(0, Math.min(1, 0.7 - sDist))
      if (sCov > 0) {
        r = Math.round(r * (1 - sCov) + 255 * sCov)
        g = Math.round(g * (1 - sCov) + 255 * sCov)
        b = Math.round(b * (1 - sCov) + 255 * sCov)
      }

      const i = (y * size + x) * 4
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = Math.round(bgCov * 255)
    }
  }
  return Buffer.from(encode({ width: size, height: size, channels: 4, depth: 8, data }))
}

function buildIco(sizes) {
  const pngs = sizes.map(sz => ({ sz, buf: makeIcoImage(sz) }))
  const headerSize = 6 + pngs.length * 16
  let offset = headerSize
  const header = Buffer.alloc(headerSize)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(pngs.length, 4)

  pngs.forEach((item, idx) => {
    const pos = 6 + idx * 16
    header[pos] = item.sz >= 256 ? 0 : item.sz
    header[pos + 1] = item.sz >= 256 ? 0 : item.sz
    header[pos + 2] = 0
    header[pos + 3] = 0
    header.writeUInt16LE(1, pos + 4)
    header.writeUInt16LE(32, pos + 6)
    header.writeUInt32LE(item.buf.length, pos + 8)
    header.writeUInt32LE(offset, pos + 12)
    offset += item.buf.length
  })
  return Buffer.concat([header, ...pngs.map(p => p.buf)])
}

fs.mkdirSync('src/assets', { recursive: true })
fs.writeFileSync('src/assets/PSComfy-Studio.ico', buildIco([16, 32, 48, 256]))

fs.mkdirSync(out + 'icons', { recursive: true })
for (const [name, rgb] of [['dark', [235, 235, 235]], ['light', [48, 48, 48]]]) {
  fs.writeFileSync(`${out}icons/${name}@1x.png`, makeIcon(23, rgb))
  fs.writeFileSync(`${out}icons/${name}@2x.png`, makeIcon(46, rgb))
}
if (fs.existsSync('src/assets/github-light.png')) {
  fs.copyFileSync('src/assets/github-light.png', out + 'icons/github-light.png')
}

fs.writeFileSync(
  out + 'THIRD-PARTY.txt',
  ['fast-png', 'iobuffer', 'pako']
    .map(n => n + '\n' + fs.readFileSync('node_modules/' + n + '/LICENSE', 'utf8'))
    .join('\n\n')
)

const textCodecBanner = `(function(){
  var g = typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this);
  if (typeof g.TextEncoder !== "function") {
    g.TextEncoder = function TextEncoder() {};
    g.TextEncoder.prototype.encode = function(str) {
      var s = String(str), out = [], i = 0;
      for (; i < s.length; i++) {
        var c = s.charCodeAt(i);
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
          var c2 = s.charCodeAt(++i);
          var cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
          out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        } else {
          out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        }
      }
      return new Uint8Array(out);
    };
  }
  var NativeTD = typeof g.TextDecoder === "function" ? g.TextDecoder : null;
  var supportsLatin1 = false;
  if (NativeTD) {
    try { new NativeTD("latin1"); supportsLatin1 = true; } catch (_) {}
  }
  if (!NativeTD || !supportsLatin1) {
    g.TextDecoder = function TextDecoder(encoding) {
      this.encoding = String(encoding || "utf-8").toLowerCase();
      this._isLatin1 = this.encoding === "latin1" || this.encoding === "iso-8859-1" || this.encoding === "windows-1252";
      this._native = (!this._isLatin1 && NativeTD) ? new NativeTD(encoding) : null;
    };
    g.TextDecoder.prototype.decode = function(buf) {
      if (!buf) return "";
      var bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer || buf, buf.byteOffset || 0, buf.byteLength || buf.length || 0);
      if (this._native) return this._native.decode(bytes);
      var out = "", i = 0;
      if (this._isLatin1) {
        for (; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
        return out;
      }
      while (i < bytes.length) {
        var b = bytes[i++];
        if (b < 0x80) out += String.fromCharCode(b);
        else if (b < 0xe0) out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i++] & 0x3f));
        else if (b < 0xf0) out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
        else {
          var cp = ((b & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
          cp -= 0x10000;
          out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
        }
      }
      return out;
    };
  }
})();`

require('esbuild').buildSync({
  entryPoints: ['src/main.js'],
  bundle: true,
  external: ['photoshop', 'uxp'],
  platform: 'browser',
  format: 'cjs',
  target: 'es2019',
  outfile: out + 'main.js',
  banner: { js: textCodecBanner },
  minify: false
})

// iobuffer eagerly constructs an encoder even though PNG chunks use ASCII only.
const bundled = fs.readFileSync(out + 'main.js', 'utf8')
fs.writeFileSync(
  out + 'main.js',
  bundled.replace('var encoder = new TextEncoder();', 'var encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;')
)
console.log('Build complete:', out + 'main.js')

fs.copyFileSync('LICENSE', out + 'LICENSE.txt')
