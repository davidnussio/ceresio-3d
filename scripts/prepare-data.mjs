// Scarica e prepara i dati swisstopo per ogni città, in public/data/<città>/:
//   - swissALTI3D (2 m) da STAC  -> terrain.dem (quote LN02 a 16 bit, differenze compresse con gzip)
//   - SWISSIMAGE da WMS          -> ortho/<E>_<N>.jpg (un file per km²), overview.jpg e overview-low.jpg
//                                   (tutta l'area in un'immagine sola, a 2 e a 8 m/px circa)
//   - REFRAME (LV95 -> WGS84)    -> griglia lat/lon/ondulazione in meta.json
//   - swissNAMES3D (toponimi)     -> names.json
//   - swissBUILDINGS3D e vegetazione (3D Tiles) -> buildings/ e trees/: il fondale, cioè edifici
//                                   semplificati e alberi di tutta l'area (scripts/backdrop.mjs)
// più i decoder Draco di three.js in public/draco (servono per gli edifici 3D).
//
// Uso: node scripts/prepare-data.mjs [--force] [lugano bellinzona …]   (senza nomi: tutte)

import { access, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fromArrayBuffer } from 'geotiff';
import { BACKDROP_FORMAT, buildBackdrop } from './backdrop.mjs';

// Area di ogni città in LV95 (EPSG:2056), allineata al chilometro.
// Il resto della configurazione (lago, luoghi) è in src/cities.ts.
const CITIES = {
	lugano: { e0: 2714000, e1: 2722000, n0: 1092000, n1: 1105000 }, // a nord fino alla Capriasca (Origlio, Ponte Capriasca, Tesserete)
	bellinzona: { e0: 2718000, e1: 2726000, n0: 1113000, n1: 1120000 },
};
const STEP = 4; // passo della griglia del terreno in metri
const ORTHO_PX = 1024; // pixel per lato di ogni km² di ortofoto
const OVERVIEW_MAX = 4096; // lato massimo dell'ortofoto d'insieme
const OVERVIEW_LOW = 4; // la versione leggera ha un quarto dei pixel per lato
const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const chosen = args.filter((a) => !a.startsWith('-'));
for (const id of chosen) if (!CITIES[id]) throw new Error(`Città sconosciuta: ${id} (disponibili: ${Object.keys(CITIES).join(', ')})`);

const CACHE = '.cache';
// Città in lavorazione: le funzioni qui sotto leggono AREA, OUT e kmTiles.
let AREA, OUT, kmTiles;

const exists = (p) => access(p).then(() => true, () => false);

async function fetchRetry(url, as = 'json', tries = 4) {
	for (let i = 0; ; i++) {
		try {
			const res = await fetch(url);
			if (!res.ok) throw new Error(`${res.status} ${url}`);
			return as === 'json' ? await res.json() : new Uint8Array(await res.arrayBuffer());
		} catch (err) {
			if (i >= tries - 1) throw err;
			await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
		}
	}
}

async function pool(items, size, fn) {
	let next = 0;
	const workers = Array.from({ length: size }, async () => {
		while (next < items.length) {
			const i = next++;
			await fn(items[i], i);
		}
	});
	await Promise.all(workers);
}

// Formula approssimata swisstopo, usata solo per il bbox della ricerca STAC.
function lv95ToWgs84Approx(e, n) {
	const y = (e - 2600000) / 1e6;
	const x = (n - 1200000) / 1e6;
	const lon = 2.6779094 + 4.728982 * y + 0.791484 * y * x + 0.1306 * y * x * x - 0.0436 * y ** 3;
	const lat = 16.9023892 + 3.238272 * x - 0.270978 * y * y - 0.002528 * x * x - 0.0447 * y * y * x - 0.014 * x ** 3;
	return { lon: (lon * 100) / 36, lat: (lat * 100) / 36 };
}


// ---------------------------------------------------------------- terreno
// Formato di terrain.dem (lo legge decodeHeights in src/geo.ts): quote a 16 bit (min + q * scale),
// ogni nodo come differenza dalla stima fatta con i vicini già scritti (sinistra + sotto - diagonale),
// a zig-zag perché le differenze piccole di segno opposto diventino numeri piccoli; prima tutti i
// byte bassi, poi tutti quelli alti, e gzip sopra. Circa un quinto del Float32 di partenza.
function encodeHeights(heights, cols, rows) {
	let min = Infinity, max = -Infinity;
	for (const h of heights) {
		if (h < min) min = h;
		if (h > max) max = h;
	}
	const scale = Math.max(0.01, (max - min) / 65535);
	const count = cols * rows;
	const q = new Uint16Array(count);
	for (let i = 0; i < count; i++) q[i] = Math.round((heights[i] - min) / scale);
	const bytes = new Uint8Array(count * 2);
	for (let r = 0; r < rows; r++)
		for (let c = 0; c < cols; c++) {
			const i = r * cols + c;
			const pred = r && c ? q[i - 1] + q[i - cols] - q[i - cols - 1] : c ? q[i - 1] : r ? q[i - cols] : 0;
			const d = ((q[i] - pred) << 16) >> 16;
			const z = ((d << 1) ^ (d >> 15)) & 0xffff;
			bytes[i] = z & 255;
			bytes[count + i] = z >> 8;
		}
	return { min, scale, data: gzipSync(bytes, { level: 9 }) };
}

function decodeHeights(data, cols, rows, { min, scale }) {
	const bytes = gunzipSync(data);
	const count = cols * rows;
	const q = new Uint16Array(count);
	const heights = new Float32Array(count);
	for (let r = 0; r < rows; r++)
		for (let c = 0; c < cols; c++) {
			const i = r * cols + c;
			const pred = r && c ? q[i - 1] + q[i - cols] - q[i - cols - 1] : c ? q[i - 1] : r ? q[i - cols] : 0;
			const z = bytes[i] | (bytes[count + i] << 8);
			q[i] = pred + ((z >>> 1) ^ -(z & 1));
			heights[i] = min + q[i] * scale;
		}
	return heights;
}

async function listAltiTiles() {
	const sw = lv95ToWgs84Approx(AREA.e0, AREA.n0);
	const ne = lv95ToWgs84Approx(AREA.e1, AREA.n1);
	let url = `https://data.geo.admin.ch/api/stac/v0.9/collections/ch.swisstopo.swissalti3d/items?bbox=${sw.lon},${sw.lat},${ne.lon},${ne.lat}&limit=100`;
	const best = new Map(); // "E-N" -> { year, href }
	while (url) {
		const page = await fetchRetry(url);
		for (const f of page.features) {
			const m = f.id.match(/_(\d{4})_(\d{4})-(\d{4})$/);
			if (!m) continue;
			const [, year, ek, nk] = m;
			const asset = Object.values(f.assets).find((a) => /_2_2056_5728\.tif$/.test(a.href));
			if (!asset) continue;
			const key = `${ek}-${nk}`;
			if (!best.has(key) || best.get(key).year < +year) best.set(key, { year: +year, href: asset.href });
		}
		url = page.links?.find((l) => l.rel === 'next')?.href;
	}
	return best;
}

async function buildTerrain() {
	const cols = (AREA.e1 - AREA.e0) / STEP + 1;
	const rows = (AREA.n1 - AREA.n0) / STEP + 1;
	const out = `${OUT}/terrain.dem`;
	await rm(`${OUT}/terrain.bin`, { force: true }); // formato precedente
	if (!FORCE && (await exists(out)) && (await exists(`${OUT}/meta.json`))) {
		const { terrain } = JSON.parse(await readFile(`${OUT}/meta.json`, 'utf8'));
		if (terrain) {
			console.log('terreno: già presente');
			return { cols, rows, terrain, heights: decodeHeights(await readFile(out), cols, rows, terrain) };
		}
	}

	console.log('terreno: cerco i tile swissALTI3D…');
	const available = await listAltiTiles();

	// Mosaico a 2 m (centri pixel a E+1, E+3, …).
	const RES = 2;
	const mw = (AREA.e1 - AREA.e0) / RES;
	const mh = (AREA.n1 - AREA.n0) / RES;
	const mosaic = new Float32Array(mw * mh).fill(NaN);

	await pool(kmTiles, 4, async ({ e, n }) => {
		const key = `${e / 1000}-${n / 1000}`;
		const info = available.get(key);
		if (!info) {
			console.warn(`  manca ${key}`);
			return;
		}
		const file = `${CACHE}/alti/${key}_${info.year}.tif`;
		let bytes;
		if (await exists(file)) bytes = await readFile(file);
		else {
			bytes = await fetchRetry(info.href, 'bin');
			await writeFile(file, bytes);
		}
		const tiff = await fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
		const img = await tiff.getImage();
		const [ox, oy] = img.getOrigin();
		const [rx] = img.getResolution();
		const w = img.getWidth();
		const h = img.getHeight();
		const [data] = await img.readRasters();
		const nodata = img.getGDALNoData();
		for (let j = 0; j < h; j++) {
			const north = oy - (j + 0.5) * rx;
			const my = Math.floor((north - AREA.n0) / RES);
			if (my < 0 || my >= mh) continue;
			for (let i = 0; i < w; i++) {
				const east = ox + (i + 0.5) * rx;
				const mx = Math.floor((east - AREA.e0) / RES);
				if (mx < 0 || mx >= mw) continue;
				const v = data[j * w + i];
				if (v !== nodata && v > -1000) mosaic[my * mw + mx] = v;
			}
		}
		console.log(`  ok ${key} (${info.year})`);
	});

	// Buchi (zone fuori copertura): riempiti con la media dei vicini, poi con una quota fissa.
	for (let pass = 0; pass < 50; pass++) {
		let holes = 0;
		const copy = mosaic.slice();
		for (let y = 0; y < mh; y++)
			for (let x = 0; x < mw; x++) {
				if (!Number.isNaN(copy[y * mw + x])) continue;
				let s = 0, c = 0;
				for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
					const v = copy[(y + dy) * mw + (x + dx)];
					if (x + dx >= 0 && x + dx < mw && y + dy >= 0 && y + dy < mh && !Number.isNaN(v)) { s += v; c++; }
				}
				if (c) mosaic[y * mw + x] = s / c;
				else holes++;
			}
		if (!holes) break;
	}
	for (let i = 0; i < mosaic.length; i++) if (Number.isNaN(mosaic[i])) mosaic[i] = 271;

	// Campionamento bilineare sui nodi della griglia (riga 0 = sud).
	const heights = new Float32Array(cols * rows);
	for (let r = 0; r < rows; r++) {
		const fy = Math.min(Math.max((r * STEP) / RES - 0.5, 0), mh - 1);
		const y0 = Math.floor(fy), y1 = Math.min(y0 + 1, mh - 1), ty = fy - y0;
		for (let c = 0; c < cols; c++) {
			const fx = Math.min(Math.max((c * STEP) / RES - 0.5, 0), mw - 1);
			const x0 = Math.floor(fx), x1 = Math.min(x0 + 1, mw - 1), tx = fx - x0;
			const a = mosaic[y0 * mw + x0] * (1 - tx) + mosaic[y0 * mw + x1] * tx;
			const b = mosaic[y1 * mw + x0] * (1 - tx) + mosaic[y1 * mw + x1] * tx;
			heights[r * cols + c] = a * (1 - ty) + b * ty;
		}
	}
	const { min, scale, data } = encodeHeights(heights, cols, rows);
	await writeFile(out, data);
	const terrain = { min, scale };
	console.log(`terreno: ${cols}×${rows} nodi scritti, ${(data.length / 1e6).toFixed(1)} MB, passo di quota ${(scale * 100).toFixed(1)} cm`);
	// le quote come le vedrà la pagina, arrotondate
	return { cols, rows, terrain, heights: decodeHeights(data, cols, rows, terrain) };
}

// ---------------------------------------------------------------- ortofoto
async function buildOrtho() {
	let done = 0;
	await pool(kmTiles, 4, async ({ e, n }) => {
		const file = `${OUT}/ortho/${e / 1000}_${n / 1000}.jpg`;
		if (!FORCE && (await exists(file))) return;
		const url =
			'https://wms.geo.admin.ch/?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=ch.swisstopo.swissimage' +
			`&STYLES=&CRS=EPSG:2056&BBOX=${e},${n},${e + 1000},${n + 1000}&WIDTH=${ORTHO_PX}&HEIGHT=${ORTHO_PX}&FORMAT=image/jpeg`;
		await writeFile(file, await fetchRetry(url, 'bin'));
		done++;
	});
	console.log(`ortofoto: ${done} nuove immagini`);
}

/** Tutta l'area in un'immagine sola: quella che si vede da lontano e nella minimappa. */
async function buildOverview() {
	const kmE = (AREA.e1 - AREA.e0) / 1000;
	const kmN = (AREA.n1 - AREA.n0) / 1000;
	// multiplo di OVERVIEW_LOW, perché anche la versione leggera abbia un numero intero di pixel
	const px = Math.min(512, Math.floor(OVERVIEW_MAX / Math.max(kmE, kmN) / OVERVIEW_LOW) * OVERVIEW_LOW);
	for (const [name, perKm] of [['overview.jpg', px], ['overview-low.jpg', px / OVERVIEW_LOW]]) {
		const file = `${OUT}/${name}`;
		if (!FORCE && (await exists(file))) continue;
		const url =
			'https://wms.geo.admin.ch/?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=ch.swisstopo.swissimage' +
			`&STYLES=&CRS=EPSG:2056&BBOX=${AREA.e0},${AREA.n0},${AREA.e1},${AREA.n1}` +
			`&WIDTH=${kmE * perKm}&HEIGHT=${kmN * perKm}&FORMAT=image/jpeg`;
		const bytes = await fetchRetry(url, 'bin');
		await writeFile(file, bytes);
		console.log(`ortofoto d'insieme: ${name}, ${kmE * perKm}×${kmN * perKm} px, ${(bytes.length / 1e6).toFixed(1)} MB`);
	}
	return px;
}

// ---------------------------------------------------------------- REFRAME
async function buildGeoGrid() {
	const ALT = 500;
	const nodes = [];
	for (let n = AREA.n0; n <= AREA.n1; n += 1000)
		for (let e = AREA.e0; e <= AREA.e1; e += 1000) nodes.push({ e, n });
	const lat = new Array(nodes.length);
	const lon = new Array(nodes.length);
	const dh = new Array(nodes.length);
	await pool(nodes, 4, async ({ e, n }, i) => {
		const r = await fetchRetry(
			`https://geodesy.geo.admin.ch/reframe/lv95towgs84?easting=${e}&northing=${n}&altitude=${ALT}&format=json`,
		);
		lon[i] = +r.easting;
		lat[i] = +r.northing;
		dh[i] = +r.altitude - ALT; // quota ellissoidica - quota LN02
	});
	console.log(`reframe: ${nodes.length} nodi`);
	return { spacing: 1000, cols: (AREA.e1 - AREA.e0) / 1000 + 1, rows: (AREA.n1 - AREA.n0) / 1000 + 1, lat, lon, dh };
}

// ---------------------------------------------------------------- toponimi
// Tipi swissNAMES3D usati e categoria per la minimappa (l'ordine è la priorità).
const NAME_KINDS = {
	See: 'lago',
	Gipfel: 'vetta',
	Haupthuegel: 'vetta',
	Huegel: 'vetta',
	Ort: 'paese',
	Quartier: 'quartiere',
	Ortsteil: 'quartiere',
	Flugplatzareal: 'luogo',
	Fliessgewaesser: 'fiume',
	Gebiet: 'zona',
	Tal: 'zona',
};

// Punto interno a un poligono il più lontano possibile dai bordi (e dal bordo dell'area).
function labelPoint(polygons) {
	const rings = polygons.flat();
	let [xmin, ymin, xmax, ymax] = [Infinity, Infinity, -Infinity, -Infinity];
	for (const ring of rings)
		for (const [x, y] of ring) {
			xmin = Math.min(xmin, x); ymin = Math.min(ymin, y);
			xmax = Math.max(xmax, x); ymax = Math.max(ymax, y);
		}
	xmin = Math.max(xmin, AREA.e0); ymin = Math.max(ymin, AREA.n0);
	xmax = Math.min(xmax, AREA.e1); ymax = Math.min(ymax, AREA.n1);
	if (xmin >= xmax || ymin >= ymax) return null;
	const inside = (x, y) => {
		let c = false;
		for (const ring of rings)
			for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
				const [xi, yi] = ring[i], [xj, yj] = ring[j];
				if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
			}
		return c;
	};
	const segDist = (x, y, [x1, y1], [x2, y2]) => {
		const dx = x2 - x1, dy = y2 - y1;
		const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy || 1)));
		return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
	};
	const stepXY = Math.max(10, Math.min(xmax - xmin, ymax - ymin) / 30);
	let best = null, bestD = -1;
	for (let y = ymin + stepXY / 2; y < ymax; y += stepXY)
		for (let x = xmin + stepXY / 2; x < xmax; x += stepXY) {
			if (!inside(x, y)) continue;
			let d = Math.min(x - AREA.e0, AREA.e1 - x, y - AREA.n0, AREA.n1 - y);
			for (const ring of rings) for (let i = 1; i < ring.length && d > bestD; i++) d = Math.min(d, segDist(x, y, ring[i - 1], ring[i]));
			if (d > bestD) { bestD = d; best = [x, y]; }
		}
	return best;
}

// Punto medio della parte di linea più lunga dentro l'area.
function linePoint(lines) {
	let best = null, bestLen = 0;
	for (const line of lines) {
		const pts = line.filter(([x, y]) => x > AREA.e0 && x < AREA.e1 && y > AREA.n0 && y < AREA.n1);
		let len = 0;
		for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
		if (len > bestLen) { bestLen = len; best = pts[Math.floor(pts.length / 2)]; }
	}
	return best;
}

async function buildNames(cols, heights) {
	const out = `${OUT}/names.json`;
	if (!FORCE && (await exists(out))) {
		console.log('toponimi: già presenti');
		return;
	}
	const { e0, n0, e1, n1 } = AREA;
	const base =
		'https://api3.geo.admin.ch/rest/services/api/MapServer/identify?geometryType=esriGeometryEnvelope' +
		`&geometry=${e0},${n0},${e1},${n1}&imageDisplay=1000,1000,96&mapExtent=${e0},${n0},${e1},${n1}` +
		'&tolerance=0&layers=all:ch.swisstopo.swissnames3d&sr=2056&returnGeometry=true&geometryFormat=geojson&limit=200';
	const features = [];
	for (let offset = 0; ; offset += 200) {
		const page = (await fetchRetry(`${base}&offset=${offset}`)).results ?? [];
		features.push(...page);
		if (page.length < 200) break;
	}

	const heightAt = (e, n) => heights[Math.round((n - n0) / STEP) * cols + Math.round((e - e0) / STEP)];

	const byKey = new Map();
	for (const f of features) {
		const p = f.properties;
		const kind = NAME_KINDS[p.objektart];
		if (!kind || p.namen_typ === 'Exonym') continue;
		const g = f.geometry;
		let pt = null;
		if (g.type === 'Point') pt = g.coordinates;
		else if (g.type === 'MultiPoint') pt = g.coordinates[0];
		else if (g.type === 'Polygon') pt = labelPoint([g.coordinates]);
		else if (g.type === 'MultiPolygon') pt = labelPoint(g.coordinates);
		else if (g.type === 'LineString') pt = linePoint([g.coordinates]);
		else if (g.type === 'MultiLineString') pt = linePoint(g.coordinates);
		if (!pt) continue;
		const [e, n] = pt;
		if (e < e0 || e > e1 || n < n0 || n > n1) continue;
		const item = { name: p.name, kind, e: Math.round(e), n: Math.round(n) };
		if (kind === 'vetta') item.h = Math.round(heightAt(e, n));
		// stesso oggetto con più nomi (es. Ceresio / Lago di Lugano): tiene il più lungo
		const key = `${p.objektart}:${f.bbox.map((v) => Math.round(v)).join(',')}`;
		const prev = byKey.get(key);
		if (!prev || item.name.length > prev.name.length) byKey.set(key, item);
	}
	const kinds = [...new Set(Object.values(NAME_KINDS))];
	const names = [...byKey.values()].sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
	await writeFile(out, JSON.stringify(names, null, '\t'));
	console.log(`toponimi: ${names.length} su ${features.length}`);
}

await cp('node_modules/three/examples/jsm/libs/draco/gltf', 'public/draco', { recursive: true });
await mkdir(`${CACHE}/alti`, { recursive: true });

for (const id of chosen.length ? chosen : Object.keys(CITIES)) {
	console.log(`\n== ${id}`);
	AREA = CITIES[id];
	OUT = `public/data/${id}`;
	kmTiles = [];
	for (let n = AREA.n0; n < AREA.n1; n += 1000)
		for (let e = AREA.e0; e < AREA.e1; e += 1000) kmTiles.push({ e, n });
	await mkdir(`${OUT}/ortho`, { recursive: true });

	const { cols, rows, terrain, heights } = await buildTerrain();
	await buildOrtho();
	const overviewPx = await buildOverview();
	const geo = await buildGeoGrid();
	await buildNames(cols, heights);

	const meta = { area: AREA, step: STEP, cols, rows, terrain, orthoPx: ORTHO_PX, overviewPx, geo, backdrop: BACKDROP_FORMAT };
	await buildBackdrop({ meta, heights, out: OUT, cache: CACHE, force: FORCE, fetchRetry, pool });

	await writeFile(`${OUT}/meta.json`, JSON.stringify(meta, null, '\t'));
	console.log(`fatto: ${OUT}/meta.json`);
}
