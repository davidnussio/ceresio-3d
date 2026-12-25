import { Matrix4, Vector3 } from 'three';

/** Impronta dei dati in public/data, calcolata da vite.config.mjs. */
declare const __DATA_VERSION__: string;

/**
 * Versione dei dati; vuota se manca, per esempio in un `pnpm dev` avviato prima che esistesse
 * vite.config.mjs: in sviluppo la cache non conta e la pagina deve funzionare lo stesso.
 */
const DATA_VERSION = typeof __DATA_VERSION__ === 'string' ? __DATA_VERSION__ : '';

/**
 * Indirizzo di un file dei dati con la loro versione: dopo un deploy con dati nuovi l'indirizzo cambia
 * e il browser non può usare quelli vecchi che ha in cache (GitHub Pages li lascia tenere 10 minuti).
 */
export function dataUrl(dataDir: string, name: string): string {
	return DATA_VERSION ? `${dataDir}${name}?v=${DATA_VERSION}` : `${dataDir}${name}`;
}

export interface Meta {
	area: { e0: number; e1: number; n0: number; n1: number };
	step: number;
	cols: number;
	rows: number;
	/** Quote di `terrain.dem`: quota = min + valore a 16 bit * scale. */
	terrain: { min: number; scale: number };
	orthoPx: number;
	/** Pixel per km della vista d'insieme completa. */
	overviewPx: number;
	/** Lato in km dei pezzi in cui è scritta la vista d'insieme completa (vedi overviewPieces). */
	overviewKm: number;
	geo: { spacing: number; cols: number; rows: number; lat: number[]; lon: number[]; dh: number[] };
	/** Formato del fondale in `buildings/` e `trees/` (scripts/backdrop.mjs); manca nei dati preparati prima che esistesse. */
	backdrop?: number;
}

/** Un pezzo della vista d'insieme: il file e il suo posto nell'immagine intera, in pixel dall'angolo sud-ovest. */
export interface OverviewPiece {
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

/**
 * La vista d'insieme completa, come la scrive buildOverview in scripts/prepare-data.mjs: a pezzi quadrati
 * di `overviewKm` da sud-ovest, gli ultimi tagliati sul bordo dell'area. Il servizio WMS non dà 20 km in
 * un'immagine sola.
 */
export function overviewPieces(meta: Meta): { width: number; height: number; pieces: OverviewPiece[] } {
	const { area, overviewPx, overviewKm } = meta;
	const kmE = (area.e1 - area.e0) / 1000;
	const kmN = (area.n1 - area.n0) / 1000;
	const pieces: OverviewPiece[] = [];
	for (let row = 0; row * overviewKm < kmN; row++)
		for (let column = 0; column * overviewKm < kmE; column++)
			pieces.push({
				name: `overview-${column}_${row}.jpg`,
				x: column * overviewKm * overviewPx,
				y: row * overviewKm * overviewPx,
				width: Math.min(overviewKm, kmE - column * overviewKm) * overviewPx,
				height: Math.min(overviewKm, kmN - row * overviewKm) * overviewPx,
			});
	return { width: kmE * overviewPx, height: kmN * overviewPx, pieces };
}

/**
 * Quote LN02 da `terrain.dem` (lo scrive encodeHeights in scripts/prepare-data.mjs): valori a 16 bit,
 * ognuno come differenza a zig-zag dalla stima fatta con i vicini (sinistra + sotto - diagonale);
 * prima tutti i byte bassi, poi quelli alti, compressi con gzip.
 */
export async function decodeHeights(res: Response, meta: Meta): Promise<Float32Array> {
	if (!res.ok || !res.body) throw new Error(`terrain.dem: ${res.status}`);
	const bytes = new Uint8Array(await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
	const { cols, rows } = meta;
	const { min, scale } = meta.terrain;
	const count = cols * rows;
	if (bytes.length !== count * 2) throw new Error('terrain.dem non corrisponde a meta.json: esegui "pnpm prepare-data"');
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

// Ellissoide WGS84
const A = 6378137;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
const DEG = Math.PI / 180;

function ecef(latDeg: number, lonDeg: number, h: number): [number, number, number] {
	const lat = latDeg * DEG;
	const lon = lonDeg * DEG;
	const s = Math.sin(lat);
	const c = Math.cos(lat);
	const n = A / Math.sqrt(1 - E2 * s * s);
	return [(n + h) * c * Math.cos(lon), (n + h) * c * Math.sin(lon), (n * (1 - E2) + h) * s];
}

/**
 * Sistema di riferimento locale della scena: origine al centro dell'area,
 * x = est, y = alto, z = sud (convenzione three.js, -z = nord).
 * Le conversioni LV95 -> WGS84 usano una griglia REFRAME interpolata,
 * così terreno ed edifici 3D (in ECEF) combaciano.
 */
export class GeoFrame {
	readonly meta: Meta;
	readonly heights: Float32Array;
	/** Cartella dei dati della città, con la barra finale (es. "data/lugano/"). */
	readonly dataDir: string;
	/** Matrice ECEF -> locale, da applicare ai tileset 3D Tiles. */
	readonly ecefToLocal = new Matrix4();
	readonly centerE: number;
	readonly centerN: number;
	/** Ondulazione al centro: quota ellissoidica - quota LN02 (circa 50 m in Ticino). */
	readonly geoidOffset: number;

	private origin: [number, number, number];
	private east: [number, number, number];
	private north: [number, number, number];
	private up: [number, number, number];
	private inv = [0, 0, 0, 0]; // affine locale (x,z) -> (dE,dN)
	private p0 = new Vector3();

	/** Indirizzo di un file della città, con la versione dei dati (vedi dataUrl). */
	dataUrl(name: string): string {
		return dataUrl(this.dataDir, name);
	}

	constructor(meta: Meta, heights: Float32Array, dataDir: string) {
		this.meta = meta;
		this.heights = heights;
		this.dataDir = dataDir;
		const { area } = meta;
		this.centerE = (area.e0 + area.e1) / 2;
		this.centerN = (area.n0 + area.n1) / 2;

		const g = this.geodetic(this.centerE, this.centerN);
		this.geoidOffset = g.dh;
		const lat = g.lat * DEG;
		const lon = g.lon * DEG;
		this.origin = ecef(g.lat, g.lon, g.dh);
		this.east = [-Math.sin(lon), Math.cos(lon), 0];
		this.north = [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)];
		this.up = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];

		const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
		const [e, n, u, o] = [this.east, this.north, this.up, this.origin];
		this.ecefToLocal.set(
			e[0], e[1], e[2], -dot(e, o),
			u[0], u[1], u[2], -dot(u, o),
			-n[0], -n[1], -n[2], dot(n, o),
			0, 0, 0, 1,
		);

		// Inversa affine locale -> LV95 (errore sub-centimetrico sull'area).
		const p0 = this.toLocal(this.centerE, this.centerN, 0, new Vector3());
		const pe = this.toLocal(this.centerE + 1000, this.centerN, 0, new Vector3()).sub(p0).divideScalar(1000);
		const pn = this.toLocal(this.centerE, this.centerN + 1000, 0, new Vector3()).sub(p0).divideScalar(1000);
		const det = pe.x * pn.z - pn.x * pe.z;
		this.inv = [pn.z / det, -pn.x / det, -pe.z / det, pe.x / det];
		this.p0.copy(p0);
	}

	/** Latitudine, longitudine e ondulazione (quota ellissoidica - LN02) interpolate. */
	geodetic(e: number, n: number) {
		const { geo, area } = this.meta;
		const fx = Math.min(Math.max((e - area.e0) / geo.spacing, 0), geo.cols - 1.000001);
		const fy = Math.min(Math.max((n - area.n0) / geo.spacing, 0), geo.rows - 1.000001);
		const x0 = Math.floor(fx);
		const y0 = Math.floor(fy);
		const tx = fx - x0;
		const ty = fy - y0;
		const i00 = y0 * geo.cols + x0;
		const i10 = i00 + 1;
		const i01 = i00 + geo.cols;
		const i11 = i01 + 1;
		const lerp = (arr: number[]) =>
			(arr[i00] * (1 - tx) + arr[i10] * tx) * (1 - ty) + (arr[i01] * (1 - tx) + arr[i11] * tx) * ty;
		// Fuori dalla griglia si estrapola linearmente lat/lon.
		const ex = (e - area.e0) / geo.spacing - fx;
		const ey = (n - area.n0) / geo.spacing - fy;
		const lat = lerp(geo.lat) + ey * (geo.lat[i01] - geo.lat[i00]);
		const lon = lerp(geo.lon) + ex * (geo.lon[i10] - geo.lon[i00]);
		return { lat, lon, dh: lerp(geo.dh) };
	}

	/** LV95 (E, N, quota LN02) -> coordinate locali della scena. */
	toLocal(e: number, n: number, h: number, out: Vector3): Vector3 {
		const g = this.geodetic(e, n);
		const p = ecef(g.lat, g.lon, h + g.dh);
		const d0 = p[0] - this.origin[0];
		const d1 = p[1] - this.origin[1];
		const d2 = p[2] - this.origin[2];
		const [E, N, U] = [this.east, this.north, this.up];
		return out.set(
			E[0] * d0 + E[1] * d1 + E[2] * d2,
			U[0] * d0 + U[1] * d1 + U[2] * d2,
			-(N[0] * d0 + N[1] * d1 + N[2] * d2),
		);
	}

	/** Coordinate locali (x, z) -> LV95 (E, N). */
	toLV95(x: number, z: number) {
		const dx = x - this.p0.x;
		const dz = z - this.p0.z;
		return {
			e: this.centerE + (this.inv[0] * dx + this.inv[1] * dz),
			n: this.centerN + (this.inv[2] * dx + this.inv[3] * dz),
		};
	}

	/** Quota LN02 del terreno in un punto LV95 (bilineare). */
	heightAt(e: number, n: number): number {
		const { area, step, cols, rows } = this.meta;
		const fx = Math.min(Math.max((e - area.e0) / step, 0), cols - 1.000001);
		const fy = Math.min(Math.max((n - area.n0) / step, 0), rows - 1.000001);
		const x0 = Math.floor(fx);
		const y0 = Math.floor(fy);
		const tx = fx - x0;
		const ty = fy - y0;
		const h = this.heights;
		const i = y0 * cols + x0;
		return (h[i] * (1 - tx) + h[i + 1] * tx) * (1 - ty) + (h[i + cols] * (1 - tx) + h[i + cols + 1] * tx) * ty;
	}

	private tmp = new Vector3();

	/** Altezza y del terreno sotto il punto locale (x, z). */
	groundY(x: number, z: number): number {
		const { e, n } = this.toLV95(x, z);
		return this.toLocal(e, n, this.heightAt(e, n), this.tmp).y;
	}

	contains(e: number, n: number) {
		const { area } = this.meta;
		return e >= area.e0 && e <= area.e1 && n >= area.n0 && n <= area.n1;
	}
}
