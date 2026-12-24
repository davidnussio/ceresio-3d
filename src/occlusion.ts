import { type Group, type InstancedMesh, type Mesh, type Object3D, Sphere, Vector3 } from 'three';
import type { GeoFrame } from './geo';

// Un profilo a 360° per fascia di distanza. Un oggetto può essere coperto
// soltanto da crinali interamente più vicini del suo punto più vicino.
const BINS = 1024;
const SCALE = BINS / (2 * Math.PI);
const STEP = 125;
const BANDS = 128;
const EDGE = 160; // divisibile per tutti i passi del terreno: 4, 8, 20, 40 m
// La camera può spostarsi di 6 m senza rifare il profilo. Restringi i crinali
// e allarga i bersagli di altrettanto, più 2 m per la proiezione locale.
const REUSE = 6;
const MARGIN = REUSE + 2;

function ridges(frame: GeoFrame, lake: number) {
	const { area, step, cols } = frame.meta;
	const edges: number[] = [];
	const a = new Vector3(), b = new Vector3();
	// Su un bordo comune a tutti i LOD il terreno non scende mai sotto il
	// minimo dei nodi del DEM. Escludi i bordi che toccano il fondale del lago.
	function add(e: number, n: number, de: number, dn: number) {
		const at = ((n - area.n0) * cols + e - area.e0) / step;
		let low = Infinity;
		for (let i = 0; i <= EDGE / step; i++) low = Math.min(low, frame.heights[at + i * (dn ? cols : 1)]);
		if (low < lake) return;
		frame.toLocal(e, n, low, a);
		frame.toLocal(e + de, n + dn, low, b);
		edges.push(a.x, a.z, b.x, b.z, Math.min(a.y, b.y) - MARGIN);
	}
	// Sovrapposizione di 40 m per coprire anche i settori a cavallo di due segmenti.
	for (let n = area.n0 + 200; n < area.n1; n += 200)
		for (let e = area.e0; e + EDGE <= area.e1; e += EDGE - 40) add(e, n, EDGE, 0);
	for (let e = area.e0 + 200; e < area.e1; e += 200)
		for (let n = area.n0; n + EDGE <= area.n1; n += EDGE - 40) add(e, n, 0, EDGE);
	return new Float64Array(edges);
}

export function createOcclusion(frame: GeoFrame, lake: number, terrain: Group, backdrop: Group, trees: Group) {
	const groups = [terrain, backdrop, trees];
	const eye = new Vector3(Infinity, 0, 0);
	const horizon = new Float64Array(BINS * BANDS);
	let edges: Float64Array | undefined;
	let revision = 0;
	function update(pos: Vector3) {
		if (eye.distanceToSquared(pos) <= REUSE * REUSE) return;
		eye.copy(pos);
		revision++;
		edges ??= ridges(frame, lake);
		horizon.fill(-Infinity);
		for (let i = 0; i < edges.length; i += 5) {
			const x = edges[i] - eye.x, z = edges[i + 1] - eye.z;
			const u = edges[i + 2] - eye.x, v = edges[i + 3] - eye.z;
			const dy = edges[i + 4] - eye.y;
			const a = Math.sqrt(x * x + z * z), b = Math.sqrt(u * u + v * v);
			const far = Math.max(a, b) + MARGIN;
			const near = Math.min(a, b) - EDGE / 2 - MARGIN;
			const band = Math.ceil(far / STEP);
			if (near < 20 || band >= BANDS) continue;
			const slope = dy / (dy >= 0 ? far : near);
			const start = Math.atan2(z, x) * SCALE;
			let end = Math.atan2(v, u) * SCALE;
			if (end - start > BINS / 2) end -= BINS;
			if (start - end > BINS / 2) end += BINS;
			// Solo settori coperti per intero, anche a cavallo di ±π.
			const pad = SCALE * Math.asin(MARGIN / near);
			const stop = Math.floor(Math.max(start, end) - pad);
			for (let k = Math.ceil(Math.min(start, end) + pad); k < stop; k++) {
				const at = band * BINS + (k & (BINS - 1));
				if (slope > horizon[at]) horizon[at] = slope;
			}
		}
		for (let i = BINS; i < horizon.length; i++)
			if (horizon[i - BINS] > horizon[i]) horizon[i] = horizon[i - BINS];
	}

	const sphere = new Sphere();
	function covered(mesh: Mesh) {
		const tree = mesh as InstancedMesh;
		if (tree.isInstancedMesh) sphere.copy(tree.boundingSphere!);
		else sphere.copy(mesh.geometry.boundingSphere!).applyMatrix4(mesh.matrixWorld);
		const x = sphere.center.x - eye.x, z = sphere.center.z - eye.z;
		const distance = Math.sqrt(x * x + z * z);
		const radius = sphere.radius + MARGIN;
		const near = distance - radius;
		if (near < STEP) return false;
		const top = (mesh.userData.top ?? sphere.center.y + sphere.radius) + MARGIN - eye.y;
		const slope = top / (top >= 0 ? near : distance + radius);
		const center = Math.atan2(z, x) * SCALE;
		const span = Math.asin(radius / distance) * SCALE;
		const base = Math.min(BANDS - 1, Math.floor(near / STEP)) * BINS;
		for (let k = Math.floor(center - span); k <= Math.floor(center + span); k++)
			if (horizon[base + (k & (BINS - 1))] <= slope) return false;
		return true;
	}

	const cache = new WeakMap<Object3D, { revision: number; covered: boolean }>();
	const hidden: Object3D[] = [];
	return {
		enabled: false,
		hidden: 0,
		render(pos: Vector3, draw: () => void) {
			this.hidden = 0;
			if (!this.enabled) return draw();
			update(pos);
			try {
				for (const group of groups) for (const mesh of group.children) {
					if (!mesh.visible || mesh.layers.mask !== 1 || (group === terrain && mesh.castShadow)) continue;
					let entry = cache.get(mesh);
					if (!entry) {
						entry = { revision: -1, covered: false };
						cache.set(mesh, entry);
					}
					if (entry.revision !== revision) {
						entry.covered = covered(mesh as Mesh);
						entry.revision = revision;
					}
					if (entry.covered) {
						// Le camere delle ombre vedono anche il layer 1. Il riflesso è già stato disegnato.
						mesh.layers.set(1);
						hidden.push(mesh);
					}
				}
				this.hidden = hidden.length;
				draw();
			} finally {
				for (const mesh of hidden) mesh.layers.set(0);
				hidden.length = 0;
			}
		},
	};
}
