import type { TilesRenderer } from '3d-tiles-renderer';
import { MeshoptSimplifier } from 'meshoptimizer';
import {
	BufferAttribute,
	BufferGeometry,
	Color,
	DoubleSide,
	Matrix3,
	Matrix4,
	Mesh,
	MeshStandardMaterial,
	type Object3D,
	type Sphere,
	Vector3,
} from 'three';

/**
 * Livelli di dettaglio per gli edifici. Il tileset swisstopo ha un solo livello
 * (solo foglie, errore geometrico 0), quindi le versioni semplificate si generano
 * qui con meshoptimizer, solo per i tile che servono e con un budget per frame.
 *
 * L'errore massimo di ogni livello vale circa un pixel alla distanza in cui entra.
 */
const LEVELS = [
	{ from: 0, error: 0 }, // completo
	{ from: 700, error: 1 },
	{ from: 2000, error: 4 },
];
const HIDE_BEYOND = 7000; // m: oltre, la nebbia li copre comunque
const IDENTITY = new Matrix4();
const HYSTERESIS = 60; // m, per non alternare livelli al confine
const BUDGET_MS = 5; // tempo massimo di semplificazione per frame

interface TileLod {
	scene: Object3D;
	meshes: (Mesh | null)[]; // uno per livello
	level: number;
	// dati per la semplificazione, liberati quando tutti i livelli sono pronti
	positions: Float32Array | null;
	indices: Uint32Array | null;
	up: Vector3; // "alto" nel sistema del tile
	roof: Color;
	wall: Color;
}

function makeMaterial(flat: boolean) {
	return new MeshStandardMaterial({
		vertexColors: true,
		roughness: 0.85,
		metalness: 0,
		side: DoubleSide,
		flatShading: flat,
	});
}

export class BuildingLod {
	private ready = false;
	private tiles: TilesRenderer;
	private queue: TileLod[] = [];
	private stats = { built: 0, ms: 0, prepared: 0, prepareMs: 0 };

	constructor(tiles: TilesRenderer) {
		this.tiles = tiles;
		MeshoptSimplifier.ready.then(() => (this.ready = true));
	}

	/**
	 * Da chiamare su `load-model`: unisce tetti e muri in un solo mesh (una draw call
	 * per tile invece di due) e prepara i dati per i livelli semplificati.
	 * `toScene` porta dal sistema del tile a quello della scena.
	 */
	prepare(scene: Object3D, toScene: Matrix4) {
		const t0 = performance.now();
		this.preparePart(scene, toScene);
		this.stats.prepared++;
		this.stats.prepareMs += performance.now() - t0;
	}

	private preparePart(scene: Object3D, toScene: Matrix4) {
		scene.updateMatrixWorld(true);
		const sceneInv = scene.matrixWorld.clone().invert();
		const parts: { mesh: Mesh; rel: Matrix4; color: Color }[] = [];
		scene.traverse((o) => {
			if (!(o instanceof Mesh) || !o.geometry.attributes.position) return;
			const m = Array.isArray(o.material) ? o.material[0] : o.material;
			parts.push({
				mesh: o,
				rel: new Matrix4().multiplyMatrices(sceneInv, o.matrixWorld),
				color: (m as MeshStandardMaterial).color?.clone() ?? new Color(0xdddddd),
			});
		});
		if (!parts.length) return;

		let vCount = 0;
		let iCount = 0;
		for (const { mesh } of parts) {
			const g = mesh.geometry;
			vCount += g.attributes.position.count;
			iCount += g.index ? g.index.count : g.attributes.position.count;
		}
		const pos = new Float32Array(vCount * 3);
		const nor = new Float32Array(vCount * 3);
		const col = new Float32Array(vCount * 3);
		const idx = new Uint32Array(iCount);

		// "alto" nel sistema del tile: direzione che `toScene * matrixWorld` porta su +y
		const toWorld = new Matrix4().multiplyMatrices(toScene, scene.matrixWorld);
		const up = new Vector3(0, 1, 0).transformDirection(toWorld.clone().invert());

		const p = new Vector3();
		const n = new Vector3();
		const nm = new Matrix3();
		let vo = 0;
		let io = 0;
		const upness: number[] = [];
		for (const { mesh, rel, color } of parts) {
			const g = mesh.geometry;
			const gp = g.attributes.position;
			const gn = g.attributes.normal;
			nm.getNormalMatrix(rel);
			const identity = rel.equals(IDENTITY);
			const plain = (a: typeof gp) => !('isInterleavedBufferAttribute' in a) && !a.normalized && a.array instanceof Float32Array;
			if (identity && plain(gp)) pos.set(gp.array as Float32Array, vo * 3);
			else
				for (let v = 0; v < gp.count; v++) {
					p.fromBufferAttribute(gp, v).applyMatrix4(rel);
					const o = (vo + v) * 3;
					pos[o] = p.x;
					pos[o + 1] = p.y;
					pos[o + 2] = p.z;
				}
			let sumUp = 0;
			if (gn) {
				if (identity && plain(gn)) nor.set(gn.array as Float32Array, vo * 3);
				for (let v = 0; v < gn.count; v++) {
					const o = (vo + v) * 3;
					if (identity && plain(gn)) n.set(nor[o], nor[o + 1], nor[o + 2]);
					else {
						n.fromBufferAttribute(gn, v).applyMatrix3(nm).normalize();
						nor[o] = n.x;
						nor[o + 1] = n.y;
						nor[o + 2] = n.z;
					}
					sumUp += Math.abs(n.x * up.x + n.y * up.y + n.z * up.z);
				}
			}
			for (let v = 0; v < gp.count; v++) {
				const o = (vo + v) * 3;
				col[o] = color.r;
				col[o + 1] = color.g;
				col[o + 2] = color.b;
			}
			upness.push(sumUp / Math.max(gp.count, 1));
			const count = g.index ? g.index.count : gp.count;
			if (g.index) {
				const src = g.index.array;
				for (let i = 0; i < count; i++) idx[io + i] = vo + src[i];
			} else for (let i = 0; i < count; i++) idx[io + i] = vo + i;
			vo += gp.count;
			io += count;
			mesh.removeFromParent();
			g.dispose();
			(Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach((m) => m.dispose());
		}

		const geom = new BufferGeometry();
		geom.setAttribute('position', new BufferAttribute(pos, 3));
		if (parts[0].mesh.geometry.attributes.normal) geom.setAttribute('normal', new BufferAttribute(nor, 3));
		else geom.computeVertexNormals();
		geom.setAttribute('color', new BufferAttribute(col, 3));
		geom.setIndex(new BufferAttribute(idx, 1));
		geom.computeBoundingSphere();
		const full = new Mesh(geom, makeMaterial(false));
		full.name = 'buildings_lod0';
		full.castShadow = full.receiveShadow = true;
		scene.add(full);
		full.updateMatrixWorld();

		// tetti = parte con le normali più verticali
		const roofPart = upness.indexOf(Math.max(...upness));
		const wallPart = parts.length > 1 ? (roofPart === 0 ? 1 : 0) : roofPart;

		scene.userData.lod = {
			scene,
			meshes: [full, null, null],
			level: 0,
			positions: pos,
			indices: idx,
			up,
			roof: parts[roofPart].color,
			wall: parts[wallPart].color,
		} satisfies TileLod;
	}

	private build(t: TileLod, level: number) {
		const pos = t.positions!;
		// salda i vertici con la stessa posizione (le normali piatte li duplicano)
		const remap = MeshoptSimplifier.generatePositionRemap(pos, 3);
		const welded = new Uint32Array(t.indices!.length);
		for (let i = 0; i < welded.length; i++) welded[i] = remap[t.indices![i]];
		const [out] = MeshoptSimplifier.simplify(welded, pos, 3, 0, LEVELS[level].error, [
			'ErrorAbsolute',
			'Prune',
			// i modelli hanno molti bordi aperti: senza Permissive quasi nulla si semplifica
			'Permissive',
		]);

		// geometria non indicizzata a facce piatte, colore da orientamento (tetto / muro)
		const n = out.length;
		const gp = new Float32Array(n * 3);
		const gc = new Float32Array(n * 3);
		const a = new Vector3();
		const b = new Vector3();
		const c = new Vector3();
		for (let f = 0; f < n; f += 3) {
			a.fromArray(pos, out[f] * 3);
			b.fromArray(pos, out[f + 1] * 3);
			c.fromArray(pos, out[f + 2] * 3);
			gp.set([a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z], f * 3);
			const normal = b.sub(a).cross(c.sub(a)).normalize();
			const color = normal.dot(t.up) > 0.35 ? t.roof : t.wall;
			for (let k = 0; k < 3; k++) gc.set([color.r, color.g, color.b], (f + k) * 3);
		}
		const geom = new BufferGeometry();
		geom.setAttribute('position', new BufferAttribute(gp, 3));
		geom.setAttribute('color', new BufferAttribute(gc, 3));
		geom.computeVertexNormals();
		geom.computeBoundingSphere();
		const mesh = new Mesh(geom, makeMaterial(true));
		mesh.name = `buildings_lod${level}`;
		mesh.userData.noCollide = true;
		mesh.visible = false;
		t.scene.add(mesh);
		mesh.updateMatrixWorld();
		t.meshes[level] = mesh;

		if (t.meshes.every(Boolean)) {
			t.positions = null;
			t.indices = null;
		}
	}

	/** Sceglie il livello di ogni tile in base alla distanza dalla camera. */
	update(cameraPos: Vector3) {
		const queue = this.queue;
		queue.length = 0;
		for (const scene of this.tiles.group.children) {
			const t = scene.userData.lod as TileLod | undefined;
			const sphere = scene.userData.sphere as Sphere | undefined;
			if (!t || !sphere) continue;
			const d = Math.max(0, sphere.center.distanceTo(cameraPos) - sphere.radius);

			// livello desiderato con isteresi rispetto all'attuale
			let want = 0;
			for (let l = LEVELS.length - 1; l > 0; l--) {
				const edge = LEVELS[l].from + (l > t.level ? HYSTERESIS : -HYSTERESIS);
				if (d > edge) {
					want = l;
					break;
				}
			}
			const hide = d > HIDE_BEYOND;
			if (!t.meshes[want]) {
				queue.push(t);
				(t as TileLod & { want?: number }).want = want;
			}
			// se il livello voluto non è pronto, usa il più vicino già costruito
			let show = want;
			while (show > 0 && !t.meshes[show]) show--;
			t.level = show;
			t.meshes.forEach((m, l) => m && (m.visible = !hide && l === show));
		}

		if (!this.ready || !queue.length) return;
		// prima i tile più vicini
		queue.sort((x, y) => (x.scene.userData.sphere as Sphere).center.distanceToSquared(cameraPos) -
			(y.scene.userData.sphere as Sphere).center.distanceToSquared(cameraPos));
		const start = performance.now();
		for (const t of queue) {
			if (performance.now() - start > BUDGET_MS) break;
			const want = (t as TileLod & { want: number }).want;
			if (!t.positions) continue;
			this.build(t, want);
			this.stats.built++;
		}
		this.stats.ms += performance.now() - start;
	}
}
