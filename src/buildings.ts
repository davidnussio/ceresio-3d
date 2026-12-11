import { TilesRenderer } from '3d-tiles-renderer';
import { GLTFExtensionsPlugin } from '3d-tiles-renderer/plugins';
import { Box3, type Camera, type Mesh, type Object3D, Sphere, Vector3, type WebGLRenderer } from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import type { Lit } from './atmosphere';
import { BuildingLod } from './buildingLod';
import type { GeoFrame } from './geo';
import type { Ortho } from './ortho';

const BUILDINGS_URL = 'https://3d.geo.admin.ch/ch.swisstopo.swissbuildings3d.3d/v1/tileset.json';

/** swissBUILDINGS3D come 3D Tiles (ECEF), riportati nel sistema locale della scena. */
export function createBuildings(frame: GeoFrame, camera: Camera, renderer: WebGLRenderer, lit: Lit, ortho: Ortho) {
	const tiles = new TilesRenderer(BUILDINGS_URL);
	const draco = new DRACOLoader().setDecoderPath('draco/');
	tiles.registerPlugin(new GLTFExtensionsPlugin({ dracoLoader: draco }));
	tiles.errorTarget = 10;
	tiles.setCamera(camera);
	tiles.setResolutionFromRenderer(camera, renderer);

	// I 3D Tiles di geo.admin.ch usano la quota LN02 come quota ellissoidica:
	// si alzano dell'ondulazione del geoide per appoggiarli al terreno.
	tiles.group.matrixAutoUpdate = false;
	tiles.group.matrix.makeTranslation(0, frame.geoidOffset, 0).multiply(frame.ecefToLocal);
	tiles.group.matrixWorldNeedsUpdate = true;

	// Livelli di dettaglio generati al volo (il tileset ne ha uno solo).
	const lod = new BuildingLod(tiles, frame, lit, ortho);

	// Nasconde gli edifici fuori dall'area del terreno e prepara i livelli di dettaglio.
	const box = new Box3();
	const center = new Vector3();
	const size = new Vector3();
	tiles.addEventListener('load-model', ({ scene }) => {
		// La scena del tile non è ancora figlia di tiles.group: il box è in ECEF.
		scene.updateMatrixWorld(true);
		box.setFromObject(scene);
		const c = box.getCenter(center).applyMatrix4(tiles.group.matrix);
		// sfera in coordinate della scena: livelli di dettaglio e riflessi del lago
		scene.userData.sphere = new Sphere(c.clone(), box.getSize(size).length() / 2);
		const { e, n } = frame.toLV95(c.x, c.z);
		if (!frame.contains(e, n)) {
			// fuori dall'area non si vede e non serve alle collisioni: resta il tile vuoto, senza geometrie
			scene.visible = false;
			scene.traverse((o) => (o as Mesh).geometry?.dispose());
			scene.clear();
			return;
		}
		lod.prepare(scene, tiles.group.matrix);
	});

	return { tiles, lod };
}

/**
 * Nasconde per la durata di `fn` i tile di edifici lontani più di `radius` da `from`.
 * Serve al passaggio di riflessione del lago: gli edifici lontani nel riflesso
 * quasi non si vedono ma costano quanto quelli vicini.
 */
export function withNearbyBuildingsOnly(tiles: TilesRenderer, from: Vector3, radius: number, fn: () => void) {
	const hidden: Object3D[] = [];
	for (const scene of tiles.group.children) {
		const s = scene.userData.sphere as Sphere | undefined;
		if (scene.visible && s && s.center.distanceTo(from) - s.radius > radius) {
			scene.visible = false;
			hidden.push(scene);
		}
	}
	try {
		fn();
	} finally {
		for (const scene of hidden) scene.visible = true;
	}
}
