import { MeshoptDecoder } from 'meshoptimizer/decoder';
import {
	BufferAttribute,
	BufferGeometry,
	Group,
	InterleavedBuffer,
	InterleavedBufferAttribute,
	type IUniform,
	type Material,
	Mesh,
	Sphere,
	Vector3,
} from 'three';
import type { Lit } from './atmosphere';
import { backdropMaterial, HYSTERESIS, NEAR, type TileLod } from './buildingLod';
import type { GeoFrame } from './geo';
import type { Ortho } from './ortho';
import { fetchData, isPermanent, newAttempts, PermanentError, recordFailure, retryDue, untilRetry, type Attempts } from './retry';

/**
 * Fondale degli edifici: tutti gli edifici dell'area, semplificati e preparati con i dati
 * (scripts/backdrop.mjs), così la città c'è dal primo frame e a ogni distanza. Lo streaming dei tile
 * swisstopo completi serve solo da vicino, dove sostituisce un edificio che si vede già: niente compare
 * più dal nulla.
 *
 * Due livelli, un file per km² ciascuno:
 *  - `far` (errore massimo 4 m): si carica per tutta l'area all'avvio, dal più vicino, e resta in memoria;
 *  - `mid` (1 m): si carica per i km² poco oltre MID e si libera quando la camera si allontana.
 * Un km² mostra `mid` entro MID metri, altrimenti `far`. Dentro il livello mostrato i triangoli sono
 * raggruppati per tile: quando da vicino arriva il tile completo, il suo intervallo si salta. I tile sono
 * in ordine di posizione, quindi il resto del km² si disegna in poche chiamate.
 *
 * Un km² di `far` arrivato a scena già visibile (connessione lenta) non compare di colpo: sale dal terreno.
 */
const FORMAT = 1;
const MAGIC = 0x44334243;
const MID = 2000; // m: entro questa distanza il km² usa il livello a 1 m, circa un pixel (su smartphone e tablet meno, vedi src/main.ts)
const MID_LOAD = 600; // m oltre quella distanza: da qui il livello a 1 m si scarica, per essere pronto quando serve
const MID_DROP = 2200; // m oltre quella distanza: da qui, dopo DROP_SECONDS, si libera
const DROP_SECONDS = 20;
const DOWNLOADS = 10;
const RISE_SECONDS = 0.9;
/** All'avvio si aspettano `far` fin qui e `mid` fin qui: il resto arriva a scena già visibile, senza che si noti. */
const SETTLE_FAR = 6000;
const SETTLE_MID = 1300;

type LevelName = 'far' | 'mid';

interface Index {
	format: number;
	cells: { id: string; far: number; mid: number; tiles: [key: string, x: number, y: number, z: number, radius: number][] }[];
}

interface Level {
	name: LevelName;
	triangles: number; // 0: il km² non ha edifici a questo livello
	state: 'none' | 'loading' | 'ready' | 'failed';
	attempts: Attempts; // dopo un download fallito: quando riprovare
	mesh: Mesh | null;
	starts: Uint32Array | null; // primo indice di ogni tile
	indices: number;
}

interface BakedTile {
	sphere: Sphere;
	cell: Cell;
	lod: TileLod | null; // il tile completo, quando è arrivato
	near: boolean; // si vede il tile completo
}

interface Cell {
	id: string;
	sphere: Sphere;
	tiles: BakedTile[];
	far: Level;
	mid: Level;
	shown: Level | null;
	dirty: boolean; // è cambiato quali tile si vedono completi
	nearCount: number;
	idle: number; // secondi da quando `mid` è oltre MID_DROP
	rise: { uniform: IUniform<number>; material: Material; t: number } | null;
}

/** Dopo l'invio alla GPU la copia in memoria non serve più. */
function freeAfterUpload(this: BufferAttribute | InterleavedBuffer) {
	(this as { array: unknown }).array = null;
}

/** Parte dell'indirizzo di un tile che non cambia con la versione dei dati: senza data e senza estensione (come in scripts/backdrop.mjs). */
export function tileKey(url: string, rootUrl: string) {
	const base = rootUrl.replace(/[^/]*$/, '');
	return url.slice(base.length).replace(/^\d{6,8}\//, '').replace(/\.\w+$/, '');
}

export class Backdrop {
	/** Da mettere in scena: i km² sono già in coordinate della scena. */
	readonly group = new Group();
	/** `failed`: i livelli che in questo momento non si sono caricati, in attesa di un nuovo tentativo o per sempre. */
	readonly stats = { cells: 0, far: 0, mid: 0, triangles: 0, failed: 0 };

	private frame: GeoFrame;
	private lit: Lit;
	private ortho: Ortho;
	private material: Material;
	private cells: Cell[] = [];
	private byKey = new Map<string, BakedTile>();
	private byLod = new Map<TileLod, BakedTile>();
	private live = new Map<TileLod, string>(); // i tile completi caricati e la loro chiave, anche quelli arrivati prima dell'indice
	private loading = 0;
	private indexed = false;
	private visible = false; // la scena si vede: da qui in poi un km² di `far` appena arrivato sale dal terreno
	private settle: (() => void) | null = null;
	private mid: number;
	private queue: { cell: Cell; level: Level; d: number }[] = [];

	/** `mid`: entro quanti metri un km² usa il livello a 1 m. */
	constructor(frame: GeoFrame, lit: Lit, ortho: Ortho, { mid = MID } = {}) {
		this.mid = mid;
		this.frame = frame;
		this.lit = lit;
		this.ortho = ortho;
		this.group.name = 'backdrop';
		this.material = backdropMaterial(lit, ortho, frame, { value: 1 });
		void this.loadIndex();
	}

	private async loadIndex() {
		const attempts = newAttempts();
		for (;;) {
			try {
				const res = await fetchData(this.frame.dataUrl('buildings/index.json'));
				const index = (await res.json()) as Index;
				if (index.format !== FORMAT) throw new PermanentError(`formato ${index.format}`);
				await MeshoptDecoder.ready;
				const level = (name: LevelName, triangles: number): Level => ({ name, triangles, state: 'none', attempts: newAttempts(), mesh: null, starts: null, indices: 0 });
				const cells: Cell[] = [];
				const byKey = new Map<string, BakedTile>();
				for (const entry of index.cells) {
					const cell: Cell = {
						id: entry.id,
						sphere: new Sphere(),
						tiles: [],
						far: level('far', entry.far),
						mid: level('mid', entry.mid),
						shown: null,
						dirty: false,
						nearCount: 0,
						idle: 0,
						rise: null,
					};
					for (const [key, x, y, z, radius] of entry.tiles) {
						const tile: BakedTile = { sphere: new Sphere(new Vector3(x, y, z), radius), cell, lod: null, near: false };
						cell.tiles.push(tile);
						byKey.set(key, tile);
					}
					cell.sphere.copy(cell.tiles[0].sphere);
					for (const tile of cell.tiles) cell.sphere.union(tile.sphere);
					cells.push(cell);
				}
				this.cells = cells;
				this.byKey = byKey;
				this.stats.cells = cells.length;
				// i tile completi arrivati prima dell'indice: da qui in poi il fondale sa di non doverli ridisegnare
				for (const [lod, key] of this.live) this.link(key, lod);
				break;
			} catch (err) {
				// senza fondale restano i soli tile vicini: la pagina funziona, ma la città lontana manca
				if (recordFailure(attempts, err)) {
					console.warn(isPermanent(attempts) ? 'Fondale degli edifici non caricato: esegui "pnpm prepare-data"' : 'Fondale degli edifici non caricato: riprovo', err);
				}
				this.indexed = true; // la scena parte lo stesso, senza aspettare il fondale
				if (isPermanent(attempts)) return;
				await untilRetry(attempts);
			}
		}
		this.indexed = true;
	}

	private async load(cell: Cell, level: Level) {
		level.state = 'loading';
		this.loading++;
		try {
			const res = await fetchData(this.frame.dataUrl(`buildings/${level.name}-${cell.id}.bin`));
			if (!res.body) throw new Error('risposta vuota');
			const bytes = new Uint8Array(await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
			const view = new DataView(bytes.buffer);
			if (view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== FORMAT) throw new PermanentError('formato non riconosciuto');
			const vertexCount = view.getUint32(8, true);
			const indexCount = view.getUint32(12, true);
			const vertexBytes = view.getUint32(16, true);
			const indexBytes = view.getUint32(20, true);
			const step = view.getFloat32(36, true);
			let at = 40;
			const starts = new Uint32Array(bytes.buffer.slice(at, at + cell.tiles.length * 4));
			at += starts.byteLength;
			const vertices = new Uint16Array(vertexCount * 6);
			MeshoptDecoder.decodeVertexBuffer(new Uint8Array(vertices.buffer), vertexCount, 12, bytes.subarray(at, at + vertexBytes));
			at += vertexBytes;
			const wide = new Uint32Array(indexCount);
			MeshoptDecoder.decodeIndexBuffer(new Uint8Array(wide.buffer), indexCount, 4, bytes.subarray(at, at + indexBytes));

			// posizione e dati dell'edificio nello stesso buffer: 12 byte per vertice
			const buffer = new InterleavedBuffer(vertices, 6);
			const geometry = new BufferGeometry();
			geometry.setAttribute('position', new InterleavedBufferAttribute(buffer, 3, 0));
			geometry.setAttribute('aFar', new InterleavedBufferAttribute(buffer, 3, 3));
			geometry.setIndex(new BufferAttribute(vertexCount > 65536 ? wide : new Uint16Array(wide), 1));
			geometry.computeBoundingSphere();
			buffer.onUpload(freeAfterUpload);
			geometry.index!.onUpload(freeAfterUpload);

			// un materiale in un array: così valgono i gruppi della geometria, cioè i tile da disegnare
			const mesh = new Mesh<BufferGeometry, Material[]>(geometry, [this.material]);
			mesh.name = `backdrop_${level.name}_${cell.id}`;
			mesh.matrixAutoUpdate = false;
			mesh.matrix.makeScale(step, step, step).setPosition(view.getFloat32(24, true), view.getFloat32(28, true), view.getFloat32(32, true));
			// oltre i 2 km l'ombra di un edificio è più piccola di un texel dell'ultima cascata
			mesh.castShadow = level.name === 'mid';
			mesh.receiveShadow = true;
			mesh.visible = false;
			this.group.add(mesh);
			mesh.updateMatrixWorld(true);
			if (import.meta.env.DEV) {
				geometry.computeBoundingBox();
				mesh.userData.top = geometry.boundingBox!.max.y * step + mesh.matrix.elements[13];
			}

			level.mesh = mesh;
			level.starts = starts;
			level.indices = indexCount;
			level.state = 'ready';
			level.attempts.failures = 0;
			this.stats[level.name]++;
			this.stats.triangles += indexCount / 3;
			if (level.name === 'far' && this.visible) {
				const uniform = { value: 0 };
				const material = backdropMaterial(this.lit, this.ortho, this.frame, uniform);
				mesh.material = [material];
				cell.rise = { uniform, material, t: 0 };
			}
		} catch (err) {
			// resta senza questo livello finché `update` non lo rimette in coda (vedi src/retry.ts)
			level.state = 'failed';
			this.stats.failed++;
			if (recordFailure(level.attempts, err)) {
				console.warn(`Fondale ${level.name} di ${cell.id} non caricato${isPermanent(level.attempts) ? '' : ': riprovo'}`, err);
			}
		} finally {
			this.loading--;
		}
	}

	private revive(level: Level) {
		level.state = 'none';
		this.stats.failed--;
	}

	private drop(cell: Cell) {
		const level = cell.mid;
		if (!level.mesh) return;
		if (cell.shown === level) cell.shown = null;
		this.group.remove(level.mesh);
		level.mesh.geometry.dispose();
		this.stats.mid--;
		this.stats.triangles -= level.indices / 3;
		level.mesh = null;
		level.starts = null;
		level.state = 'none';
		cell.idle = 0;
	}

	/** Disegna del livello solo i tile che non si vedono già completi: intervalli contigui, uno per gruppo. */
	private draw(cell: Cell, level: Level) {
		const mesh = level.mesh!;
		const starts = level.starts!;
		const { tiles } = cell;
		mesh.geometry.clearGroups();
		let from = -1;
		for (let i = 0; i <= tiles.length; i++) {
			const visible = i < tiles.length && !tiles[i].near;
			if (visible && from < 0) from = starts[i];
			else if (!visible && from >= 0) {
				const to = i < tiles.length ? starts[i] : level.indices;
				if (to > from) mesh.geometry.addGroup(from, to - from, 0);
				from = -1;
			}
		}
		mesh.visible = mesh.geometry.groups.length > 0;
	}

	/** Un tile completo è arrivato: se il fondale lo conosce, da qui in poi decide lui quando si vede. */
	attach(key: string, lod: TileLod) {
		this.live.set(lod, key);
		this.link(key, lod);
	}

	private link(key: string, lod: TileLod) {
		const tile = this.byKey.get(key);
		if (!tile) return;
		tile.lod = lod;
		lod.baked = true;
		this.byLod.set(lod, tile);
		tile.cell.dirty = true;
	}

	detach(lod: TileLod) {
		this.live.delete(lod);
		const tile = this.byLod.get(lod);
		if (!tile) return;
		this.byLod.delete(lod);
		tile.lod = null;
		tile.cell.dirty = true;
	}

	/**
	 * Si risolve quando attorno alla camera c'è quello che il fondale può dare: `far` per qualche chilometro
	 * e `mid` per i km² vicini. Serve all'avvio, per mostrare la scena già completa.
	 */
	whenSettled() {
		return new Promise<void>((resolve) => {
			this.settle = resolve;
		});
	}

	/** Da chiamare quando la scena diventa visibile. */
	reveal() {
		this.visible = true;
	}

	/** Sceglie il livello di ogni km² e i tile completi da mostrare al suo posto. Restituisce true se è cambiato qualcosa. */
	update(cameraPos: Vector3, dt: number) {
		if (!this.indexed) return false;
		let changed = false;
		const queue = this.queue;
		queue.length = 0;
		let pending = 0;
		const now = performance.now();
		for (const cell of this.cells) {
			const d = Math.max(0, cell.sphere.center.distanceTo(cameraPos) - cell.sphere.radius);
			const { far, mid } = cell;

			// un download fallito torna in coda quando è ora di riprovare
			if (far.state === 'failed' && retryDue(far.attempts, now)) this.revive(far);
			if (mid.state === 'failed' && retryDue(mid.attempts, now)) this.revive(mid);

			// download: prima il più vicino; a pari distanza `far`, che è quello che riempie l'orizzonte
			if (far.state === 'none' && far.triangles) queue.push({ cell, level: far, d });
			if (d < SETTLE_FAR && far.triangles && (far.state === 'none' || far.state === 'loading')) pending++;
			if (d < this.mid + MID_LOAD && mid.triangles) {
				if (mid.state === 'none') queue.push({ cell, level: mid, d: d + 400 });
				if (d < Math.min(SETTLE_MID, this.mid) && (mid.state === 'none' || mid.state === 'loading')) pending++;
			}
			if (mid.state === 'ready' && d > this.mid + MID_DROP) {
				if ((cell.idle += dt) > DROP_SECONDS) this.drop(cell);
			} else cell.idle = 0;

			// tile completi al posto del fondale
			if (cell.dirty || cell.nearCount > 0 || d < NEAR + HYSTERESIS) {
				let count = 0;
				for (const tile of cell.tiles) {
					let near = false;
					// Vale solo il tile che la libreria ha messo in scena: uno fuori dall'inquadratura ne è tolto, e
					// allora resta il fondale, che così continua a fare ombra anche da dietro la camera.
					if (tile.lod) {
						if (tile.lod.scene.parent) {
							const td = Math.max(0, tile.sphere.center.distanceTo(cameraPos) - tile.sphere.radius);
							near = td < NEAR + (tile.near ? HYSTERESIS : -HYSTERESIS);
						}
						tile.lod.shown = near;
					}
					if (near !== tile.near) {
						tile.near = near;
						cell.dirty = true;
					}
					if (near) count++;
				}
				cell.nearCount = count;
			}

			const wantMid = d < this.mid + (cell.shown === mid ? HYSTERESIS : -HYSTERESIS);
			const level = wantMid && mid.state === 'ready' ? mid : far.state === 'ready' ? far : mid.state === 'ready' ? mid : null;
			if (level !== cell.shown || (cell.dirty && level)) {
				if (cell.shown && cell.shown !== level && cell.shown.mesh) cell.shown.mesh.visible = false;
				cell.shown = level;
				if (level) this.draw(cell, level);
				changed = true;
			}
			cell.dirty = false;

			if (cell.rise) {
				const rise = cell.rise;
				rise.t = Math.min(1, rise.t + dt / RISE_SECONDS);
				rise.uniform.value = 1 - (1 - rise.t) ** 3;
				changed = true;
				if (rise.t >= 1) {
					if (far.mesh) far.mesh.material = [this.material];
					rise.material.dispose();
					cell.rise = null;
				}
			}
		}
		if (queue.length && this.loading < DOWNLOADS) {
			queue.sort((a, b) => a.d - b.d);
			for (const { cell, level } of queue) {
				if (this.loading >= DOWNLOADS) break;
				void this.load(cell, level);
			}
		}
		if (!pending && this.settle) {
			this.settle();
			this.settle = null;
		}
		return changed;
	}

	/** Per la durata di `fn` nasconde i km² più lontani di `radius` da `from` (riflesso del lago). */
	withNearbyOnly(from: Vector3, radius: number, fn: () => void) {
		const hidden: Mesh[] = [];
		for (const cell of this.cells) {
			const mesh = cell.shown?.mesh;
			if (mesh?.visible && cell.sphere.center.distanceTo(from) - cell.sphere.radius > radius) {
				mesh.visible = false;
				hidden.push(mesh);
			}
		}
		try {
			fn();
		} finally {
			for (const mesh of hidden) mesh.visible = true;
		}
	}
}
