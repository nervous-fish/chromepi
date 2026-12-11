// Render the pi logo (4x4 grid from pi-logo.js) to PNG icons, crisp nearest-neighbour, transparent bg.
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const C = [0xe4, 0x8a, 0x7a], B = [0x4f, 0x8e, 0xb3], Y = [0xea, 0xb6, 0x5d];
const GRID = [
  [C, C, C, null],
  [B, null, C, null],
  [B, B, null, Y],
  [B, null, null, Y],
];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

function png(size) {
  // logo occupies the full square except a margin so it doesn't touch toolbar edges
  const margin = Math.max(1, Math.round(size / 16));
  const cell = Math.floor((size - 2 * margin) / 4);
  const off = Math.floor((size - cell * 4) / 2);
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const gx = Math.floor((x - off) / cell), gy = Math.floor((y - off) / cell);
      const col = gx >= 0 && gx < 4 && gy >= 0 && gy < 4 ? GRID[gy][gx] : null;
      const i = y * (size * 4 + 1) + 1 + x * 4;
      if (col) { raw[i] = col[0]; raw[i + 1] = col[1]; raw[i + 2] = col[2]; raw[i + 3] = 255; }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

for (const s of [16, 32, 48, 128]) writeFileSync(`chrome/icons/icon${s}.png`, png(s));
console.log("ok");
