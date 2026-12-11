import type { TilesRenderer } from '3d-tiles-renderer';
import { DoubleSide, type Group, Matrix4, Mesh, type Object3D, Ray, Sphere, Vector3 } from 'three';
import { type HitPointInfo, MeshBVH } from 'three-mesh-bvh';

interface Collider {
	mesh: Mesh;
	scene: Object3D;
	toWorld: Matrix4; // mesh -> scena locale (fisso: il gruppo dei tile non si muove)
	toLocal: Matrix4;
	sphere: Sphere; // in coordinate della scena
	bvh?: MeshBVH;
}

/**
 * Collisioni con gli edifici 3D caricati (anche quelli fuori dall'inquadratura,
 * finché restano nella cache dei tile). Il BVH di ogni mesh si costruisce solo
 * la prima volta che serve.
 */
export class BuildingCollider {
	enabled = true;
	private colliders = new Map<Object3D, Collider[]>();
	private group: Group;

	private local = new Vector3();
	private dir = new Vector3();
	private hit: HitPointInfo = { point: new Vector3(), distance: 0, faceIndex: 0 };
	private ray = new Ray();

	constructor(tiles: TilesRenderer) {
		this.group = tiles.group;
		tiles.addEventListener('load-model', ({ scene }) => {
			// La scena non è ancora figlia del gruppo: matrixWorld qui è relativa al tile (ECEF).
			scene.updateMatrixWorld(true);
			const list: Collider[] = [];
			scene.traverse((o) => {
				if (!(o instanceof Mesh) || o.userData.noCollide || !o.geometry.attributes.position) return;
				const toWorld = new Matrix4().multiplyMatrices(this.group.matrix, o.matrixWorld);
				o.geometry.computeBoundingSphere();
				list.push({
					mesh: o,
					scene,
					toWorld,
					toLocal: toWorld.clone().invert(),
					sphere: o.geometry.boundingSphere!.clone().applyMatrix4(toWorld),
				});
			});
			this.colliders.set(scene, list);
		});
		tiles.addEventListener('dispose-model', ({ scene }) => {
			this.colliders.delete(scene);
		});
	}

	/** `always`: anche con la collisione spenta (N), purché gli edifici siano visibili. */
	private *near(center: Vector3, radius: number, always = false) {
		if ((!this.enabled && !always) || !this.group.visible) return;
		for (const list of this.colliders.values()) {
			if (!list.length || !list[0].scene.visible) continue; // fuori area
			for (const c of list) {
				if (c.sphere.center.distanceTo(center) > c.sphere.radius + radius) continue;
				c.bvh ??= new MeshBVH(c.mesh.geometry);
				yield c as Collider & { bvh: MeshBVH };
			}
		}
	}

	/**
	 * Spinge la sfera (centro `pos`, raggio `radius`) fuori dagli edifici.
	 * Restituisce la normale media di contatto (lunghezza 0 se nessun contatto).
	 */
	pushOut(pos: Vector3, radius: number, normal = new Vector3()): Vector3 {
		normal.set(0, 0, 0);
		for (let iter = 0; iter < 4; iter++) {
			let moved = false;
			for (const c of this.near(pos, radius)) {
				this.local.copy(pos).applyMatrix4(c.toLocal);
				const res = c.bvh.closestPointToPoint(this.local, this.hit, 0, radius);
				if (!res || res.distance >= radius) continue;
				// direzione di spinta in coordinate della scena
				this.dir.subVectors(this.local, res.point).transformDirection(c.toWorld);
				if (res.distance < 1e-4) this.dir.set(0, 1, 0);
				pos.addScaledVector(this.dir, radius - res.distance + 1e-3);
				normal.add(this.dir);
				moved = true;
			}
			if (!moved) break;
		}
		return normal.lengthSq() > 0 ? normal.normalize() : normal;
	}

	/**
	 * Primo edificio lungo il raggio da `from` nella direzione `dir` (unitaria), entro `maxDist`.
	 * Restituisce la distanza e scrive in `normal` la normale della faccia colpita, rivolta verso `from`; null se non c'è.
	 * Vale anche con la collisione spenta: serve a sapere cosa si vede, non dove si può passare.
	 */
	raycast(from: Vector3, dir: Vector3, maxDist: number, normal: Vector3): number | null {
		let best: number | null = null;
		const probe = this.local.copy(from).addScaledVector(dir, maxDist / 2);
		for (const c of this.near(probe, maxDist / 2, true)) {
			this.ray.origin.copy(from).applyMatrix4(c.toLocal);
			this.ray.direction.copy(dir).transformDirection(c.toLocal);
			const hit = c.bvh.raycastFirst(this.ray, DoubleSide, 0, best ?? maxDist);
			if (!hit?.face) continue;
			best = hit.distance;
			normal.copy(hit.face.normal).transformDirection(c.toWorld);
		}
		if (best !== null && normal.dot(dir) > 0) normal.negate();
		return best;
	}

	/** Quota y della prima superficie di edificio sotto `from` entro `maxDist`, o null. Con `always` anche a collisione spenta. */
	surfaceBelow(from: Vector3, maxDist: number, always = false): number | null {
		let best: number | null = null;
		const probe = new Vector3(from.x, from.y - maxDist / 2, from.z);
		for (const c of this.near(probe, maxDist / 2, always)) {
			this.ray.origin.copy(from).applyMatrix4(c.toLocal);
			this.ray.direction.set(0, -1, 0).transformDirection(c.toLocal);
			const hit = c.bvh.raycastFirst(this.ray, DoubleSide, 0, maxDist);
			if (!hit) continue;
			const y = from.y - hit.distance;
			if (best === null || y > best) best = y;
		}
		return best;
	}
}
