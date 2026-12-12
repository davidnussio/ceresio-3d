import type { TilesRenderer } from '3d-tiles-renderer';
import {
	type BufferAttribute,
	type BufferGeometry,
	Group,
	InstancedBufferAttribute,
	InstancedMesh,
	type Mesh,
	MeshStandardMaterial,
	type Object3D,
	type Sphere,
	Vector3,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Lit } from './atmosphere';
import { cellHash, FACADE, isBalcony, isShop, shutterColor, type TileLod } from './buildingLod';
import modelsUrl from './models/facciata.glb?url';

/**
 * Elementi di facciata veri sugli edifici vicini alla camera: cornici in pietra con il serramento,
 * persiane aperte o chiuse, porte-finestre e balconi con la ringhiera. I modelli sono fatti in
 * Blender (scripts/blender/modelli.py) e ripetuti con InstancedMesh.
 *
 * Lo shader degli edifici (src/buildingLod.ts) dipinge sui muri una griglia di finestre. Qui si
 * ritrovano le stesse celle sulla geometria del tile, muro per muro, e in ogni cella che sta tutta
 * dentro il muro si posa l'elemento che lo shader ha dipinto: da lontano resta il disegno, da
 * vicino il disegno prende spessore, fa ombra e la ringhiera si vede contro il cielo.
 */
const BUILD_WITHIN = 170; // m dal tile: entro questa distanza si preparano i suoi elementi
const DROP_BEYOND = 330; // m dal tile: oltre, si liberano
const SHOW_WITHIN = 130; // m dal gruppo di elementi: fin dove si vedono i balconi; il resto si ferma prima (PARTS.reach)
const HYSTERESIS = 10; // m
const PLANE_GAP = 0.08; // m: due triangoli sono dello stesso muro se i loro piani distano meno
const VERTICAL = 0.2; // un muro ha la normale quasi orizzontale
const SHUTTER_GAIN = 1.35; // le lamelle del modello sono più scure del colore pieno dipinto dallo shader

const HW = ((FACADE.hi[0] - FACADE.lo[0]) * FACADE.cellW) / 2;
const HH = ((FACADE.hi[1] - FACADE.lo[1]) * FACADE.cellH) / 2;
const CENTER_Y = (FACADE.lo[1] + FACADE.hi[1]) / 2; // centro dell'apertura, in frazione della cella

/**
 * Elementi del file dei modelli: quanto muro libero serve attorno al centro dell'apertura (m) e fin
 * dove si mostrano, in frazione della portata. Una cornice larga dieci centimetri a 85 m è già sotto
 * il pixel, un balcone si nota fino a 130: fermare prima gli elementi piccoli dimezza i triangoli.
 */
const PARTS = {
	finestra: { left: HW + 0.2, down: HH + 0.1, up: HH + 0.2, shadow: false, reach: 0.65 },
	porta: { left: HW + 0.2, down: CENTER_Y * FACADE.cellH - 0.02, up: HH + 0.2, shadow: false, reach: 0.65 },
	persiane: { left: HW + 0.72, down: HH, up: HH, shadow: false, reach: 0.85 },
	'persiane-chiuse': { left: HW, down: HH, up: HH, shadow: false, reach: 0.65 },
	balcone: { left: 1.3, down: CENTER_Y * FACADE.cellH + 0.45, up: 0, shadow: true, reach: 1 },
} as const;
type Part = keyof typeof PARTS;
const PART_NAMES = Object.keys(PARTS) as Part[];
const TINTED: ReadonlySet<Part> = new Set<Part>(['persiane', 'persiane-chiuse']);

interface Chunk {
	meshes: { mesh: InstancedMesh; reach: number }[];
	sphere: Sphere;
}
interface TileFacade {
	chunks: Chunk[];
	instances: number;
}

/** Un muro: triangoli complanari dello stesso edificio, nelle coordinate (lungo il muro, altezza sulla base). */
interface Wall {
	k: number;
	height: number;
	base: number;
	ax: number; // direzione lungo il muro, in pianta (x, z): quella che usa lo shader
	az: number;
	d: number; // distanza del piano dall'origine lungo la normale
	tris: number[]; // u, y per vertice
}

export class Facades {
	/** Da mettere in scena: gli elementi sono già in coordinate della scena. */
	readonly group = new Group();
	readonly stats = { tiles: 0, instances: 0, ms: 0 };
	enabled = true;

	private tiles: TilesRenderer;
	private material: MeshStandardMaterial;
	private parts: Record<Part, BufferGeometry> | null = null;
	private built = new Map<Object3D, TileFacade>();
	private range: number;

	constructor(tiles: TilesRenderer, lit: Lit, { range = SHOW_WITHIN } = {}) {
		this.tiles = tiles;
		this.range = range;
		this.group.name = 'facades';
		// un solo materiale: il colore sta nei vertici dei modelli, quello delle persiane nell'istanza
		this.material = lit(new MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 }), 'facade');
		void this.load();
		tiles.addEventListener('dispose-model', ({ scene }) => this.drop(scene));
	}

	private async load() {
		try {
			const gltf = await new GLTFLoader().loadAsync(modelsUrl);
			const parts = {} as Record<Part, BufferGeometry>;
			for (const name of PART_NAMES) {
				const mesh = gltf.scene.getObjectByName(name) as Mesh | undefined;
				if (!mesh?.geometry) throw new Error(`manca «${name}»`);
				mesh.geometry.deleteAttribute('uv');
				parts[name] = mesh.geometry;
			}
			this.parts = parts;
		} catch (err) {
			// senza modelli restano le finestre dipinte dallo shader
			console.warn('Elementi di facciata non caricati', err);
		}
	}

	/** Prepara gli elementi dei tile vicini (uno per frame), mostra quelli a portata e libera i lontani. */
	update(cameraPos: Vector3) {
		const visible = this.enabled && this.tiles.group.visible;
		let changed = visible !== this.group.visible;
		this.group.visible = visible;
		if (!this.parts || !visible) return changed;
		let next: Object3D | undefined;
		let nextD = Math.min(BUILD_WITHIN, this.range + 40);
		for (const scene of this.tiles.group.children) {
			const lod = scene.userData.lod as TileLod | undefined;
			const sphere = scene.userData.sphere as Sphere | undefined;
			if (!lod || !sphere) continue;
			const d = Math.max(0, sphere.center.distanceTo(cameraPos) - sphere.radius);
			const tile = this.built.get(scene);
			if (!tile) {
				if (d < nextD) {
					next = scene;
					nextD = d;
				}
				continue;
			}
			if (d > DROP_BEYOND) {
				this.drop(scene);
				continue;
			}
			// solo con il livello completo: gli altri non hanno gli stessi muri
			const usable = lod.level === 0 && scene.visible;
			for (const chunk of tile.chunks) {
				const cd = chunk.sphere.center.distanceTo(cameraPos) - chunk.sphere.radius;
				for (const { mesh, reach } of chunk.meshes) {
					const show = usable && cd < this.range * reach + (mesh.visible ? HYSTERESIS : -HYSTERESIS);
					if (mesh.castShadow && mesh.visible !== show) changed = true;
					mesh.visible = show;
				}
			}
		}
		if (next) this.build(next);
		return changed;
	}

	private drop(scene: Object3D) {
		const tile = this.built.get(scene);
		if (!tile) return;
		for (const chunk of tile.chunks)
			for (const { mesh } of chunk.meshes) {
				this.group.remove(mesh);
				mesh.dispose();
			}
		this.built.delete(scene);
		this.stats.tiles--;
		this.stats.instances -= tile.instances;
	}

	private build(scene: Object3D) {
		const t0 = performance.now();
		const lod = scene.userData.lod as TileLod;
		const center = (scene.userData.sphere as Sphere).center;
		const mesh = lod.meshes[0]!;
		mesh.updateWorldMatrix(true, false); // un tile appena arrivato non è ancora stato disegnato

		// quattro gruppi per tile, attorno al suo centro: ognuno si mostra e si scarta per conto suo
		const lists: Record<Part, number[]>[] = Array.from({ length: 4 }, () => ({
			finestra: [],
			porta: [],
			persiane: [],
			'persiane-chiuse': [],
			balcone: [],
		}));
		let instances = 0;
		for (const wall of walls(mesh)) {
			const { k, height, ax, az } = wall;
			const offset = (k / 4096) * 17; // lo stesso scostamento della griglia che usa lo shader
			let u0 = Infinity;
			let u1 = -Infinity;
			for (let i = 0; i < wall.tris.length; i += 2) {
				u0 = Math.min(u0, wall.tris[i]);
				u1 = Math.max(u1, wall.tris[i]);
			}
			const floors = Math.floor((height - FACADE.eave) / FACADE.cellH);
			const shutters = k % 3 !== 0; // due edifici su tre hanno le persiane a battente
			const [r, g, b] = shutterColor(k);
			// in pianta la normale verso fuori è (az, -ax), perpendicolare alla direzione lungo il muro
			const nx = az;
			const nz = -ax;
			for (let cy = 0; cy < floors; cy++) {
				const y = (cy + CENTER_Y) * FACADE.cellH;
				for (let cx = Math.floor(u0 / FACADE.cellW + offset); cx <= Math.floor(u1 / FACADE.cellW + offset); cx++) {
					if (isShop(cy, k, height)) continue;
					const u = (cx + 0.5 - offset) * FACADE.cellW;
					const door = isBalcony(cx, cy, k, height);
					const fits = (part: Part) => covers(wall, u - PARTS[part].left, u + PARTS[part].left, y - PARTS[part].down, y + PARTS[part].up);
					const picked: Part[] = [];
					if (door) {
						// senza posto per il balcone la porta-finestra resta dipinta
						if (fits('balcone') && fits('porta')) picked.push('porta', 'balcone');
					} else if (fits('finestra')) {
						picked.push('finestra');
						if (cellHash(cx, cy, k) < FACADE.closed) picked.push('persiane-chiuse');
						else if (shutters && fits('persiane')) picked.push('persiane');
					}
					if (!picked.length) continue;
					const px = ax * u + nx * wall.d;
					const pz = az * u + nz * wall.d;
					const list = lists[(px < center.x ? 0 : 1) + (pz < center.z ? 0 : 2)];
					// colonne della matrice: x lungo il muro (verso opposto, perché la terna resti destra), y in alto, z verso fuori
					for (const part of picked) list[part].push(-ax, 0, -az, 0, 0, 1, 0, 0, nx, 0, nz, 0, px, wall.base + y, pz, 1, r, g, b);
					instances += picked.length;
				}
			}
		}

		const chunks: Chunk[] = [];
		for (const list of lists) {
			const meshes: Chunk['meshes'] = [];
			let sphere: Sphere | null = null;
			for (const part of PART_NAMES) {
				const data = list[part];
				const count = data.length / 19;
				if (!count) continue;
				const im = new InstancedMesh(this.parts![part], this.material, count);
				const matrices = im.instanceMatrix.array as Float32Array;
				const colors = TINTED.has(part) ? new Float32Array(count * 3) : null;
				for (let i = 0; i < count; i++) {
					for (let c = 0; c < 16; c++) matrices[i * 16 + c] = data[i * 19 + c];
					if (colors) for (let c = 0; c < 3; c++) colors[i * 3 + c] = data[i * 19 + 16 + c] * SHUTTER_GAIN;
				}
				if (colors) im.instanceColor = new InstancedBufferAttribute(colors, 3);
				im.name = `facade_${part}`;
				im.matrixAutoUpdate = false;
				im.castShadow = PARTS[part].shadow;
				im.receiveShadow = true;
				im.visible = false;
				im.computeBoundingSphere();
				sphere = sphere ? sphere.union(im.boundingSphere!) : im.boundingSphere!.clone();
				this.group.add(im);
				meshes.push({ mesh: im, reach: PARTS[part].reach });
			}
			if (sphere) chunks.push({ meshes, sphere });
		}
		this.built.set(scene, { chunks, instances });
		this.stats.tiles++;
		this.stats.instances += instances;
		this.stats.ms += performance.now() - t0;
	}
}

/**
 * Muri del livello completo di un tile. Ogni triangolo verticale va con quelli dello stesso edificio
 * che hanno la stessa normale e lo stesso piano; le coordinate lungo il muro si calcolano come nello
 * shader, dalla normale a 8 bit del vertice, perché la griglia cada negli stessi punti.
 */
function walls(mesh: Mesh): Wall[] {
	const geometry = mesh.geometry;
	const pos = geometry.attributes.position.array;
	const nor = geometry.attributes.normal as BufferAttribute;
	const info = geometry.attributes.aInfo.array;
	const index = geometry.index!.array;
	const m = mesh.matrixWorld.elements;

	interface Facet {
		d: number;
		uy: number[];
	}
	const groups = new Map<string, { k: number; height: number; base: number; ax: number; az: number; facets: Facet[] }>();
	for (let f = 0; f < index.length; f += 3) {
		const i = index[f];
		if (info[i * 4 + 3] + info[index[f + 1] * 4 + 3] + info[index[f + 2] * 4 + 3] > 0) continue; // tetto
		const nx = nor.getX(i);
		const ny = nor.getY(i);
		const nz = nor.getZ(i);
		const wx = m[0] * nx + m[4] * ny + m[8] * nz;
		const wy = m[1] * nx + m[5] * ny + m[9] * nz;
		const wz = m[2] * nx + m[6] * ny + m[10] * nz;
		if (Math.abs(wy) > VERTICAL * Math.hypot(wx, wy, wz)) continue;
		// come vAlong nello shader
		let ax = -wz + 1e-4;
		let az = wx;
		const length = Math.hypot(ax, az);
		if (length < 1e-6) continue;
		ax /= length;
		az /= length;

		const k = Math.floor(info[i * 4 + 2] * 4096 + 0.5);
		const base = info[i * 4];
		const key = `${k}/${base.toFixed(1)}/${nor.array[i * 3]}/${nor.array[i * 3 + 1]}/${nor.array[i * 3 + 2]}`;
		let group = groups.get(key);
		if (!group) groups.set(key, (group = { k, height: info[i * 4 + 1], base, ax, az, facets: [] }));
		const uy: number[] = [];
		let d = 0;
		for (let c = 0; c < 3; c++) {
			const v = index[f + c] * 3;
			const x = m[0] * pos[v] + m[4] * pos[v + 1] + m[8] * pos[v + 2] + m[12];
			const y = m[1] * pos[v] + m[5] * pos[v + 1] + m[9] * pos[v + 2] + m[13];
			const z = m[2] * pos[v] + m[6] * pos[v + 1] + m[10] * pos[v + 2] + m[14];
			uy.push(x * ax + z * az, y - base);
			d += (x * az - z * ax) / 3;
		}
		group.facets.push({ d, uy });
	}

	const out: Wall[] = [];
	for (const group of groups.values()) {
		group.facets.sort((p, q) => p.d - q.d);
		let wall: Wall | null = null;
		let last = -Infinity;
		for (const facet of group.facets) {
			if (!wall || facet.d - last > PLANE_GAP) {
				wall = { k: group.k, height: group.height, base: group.base, ax: group.ax, az: group.az, d: facet.d, tris: [] };
				out.push(wall);
			}
			wall.tris.push(...facet.uy);
			wall.d = facet.d; // il piano più esterno del gruppo
			last = facet.d;
		}
	}
	return out;
}

/** Il rettangolo sta tutto dentro i triangoli del muro: lo si prova in una griglia di punti. */
function covers(wall: Wall, u0: number, u1: number, y0: number, y1: number) {
	const t = wall.tris;
	for (let a = 0; a <= 3; a++)
		for (let b = 0; b <= 3; b++) {
			const u = u0 + ((u1 - u0) * a) / 3;
			const y = y0 + ((y1 - y0) * b) / 3;
			let inside = false;
			for (let i = 0; i < t.length && !inside; i += 6) {
				const e0 = (t[i + 2] - t[i]) * (y - t[i + 1]) - (t[i + 3] - t[i + 1]) * (u - t[i]);
				const e1 = (t[i + 4] - t[i + 2]) * (y - t[i + 3]) - (t[i + 5] - t[i + 3]) * (u - t[i + 2]);
				const e2 = (t[i] - t[i + 4]) * (y - t[i + 5]) - (t[i + 1] - t[i + 5]) * (u - t[i + 4]);
				inside = (e0 >= -1e-3 && e1 >= -1e-3 && e2 >= -1e-3) || (e0 <= 1e-3 && e1 <= 1e-3 && e2 <= 1e-3);
			}
			if (!inside) return false;
		}
	return true;
}
