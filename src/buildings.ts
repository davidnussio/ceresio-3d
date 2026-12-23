import type { TilesRenderer } from '3d-tiles-renderer';
import { Box3, type Camera, type Mesh, type Object3D, Sphere, Vector3, type WebGLRenderer } from 'three';
import type { Lit } from './atmosphere';
import { Backdrop, tileKey } from './backdrop';
import { BuildingLod, HYSTERESIS, NEAR, type TileLod } from './buildingLod';
import { Facades } from './facade';
import type { GeoFrame } from './geo';
import type { Ortho } from './ortho';
import { createTiles } from './tiles';

const BUILDINGS_URL = 'https://3d.geo.admin.ch/ch.swisstopo.swissbuildings3d.3d/v1/tileset.json';
/** I tile completi si scaricano un po' prima della distanza a cui si mostrano: quando servono sono già lì. */
const LOAD_WITHIN = NEAR + HYSTERESIS + 140;
/** Entro questa distanza si scaricano anche quelli alle spalle: girandosi, la città vicina è già completa. */
const LOAD_AROUND = 450;

/**
 * Edifici: il fondale preparato con i dati (tutta l'area, dal primo frame) e, da vicino, i tile
 * swissBUILDINGS3D completi in streaming (3D Tiles in ECEF, riportati nel sistema locale della scena).
 */
export function createBuildings(
	frame: GeoFrame,
	camera: Camera,
	renderer: WebGLRenderer,
	lit: Lit,
	ortho: Ortho,
	/** `facadeRange`: fin dove si vedono gli elementi di facciata; `mid`: fin dove il fondale usa il livello a 1 m. */
	{ facadeRange, mid }: { facadeRange?: number; mid?: number } = {},
) {
	const tiles = createTiles(BUILDINGS_URL, { within: LOAD_WITHIN, around: LOAD_AROUND });
	// basta che i nodi sopra le foglie si aprano entro LOAD_WITHIN: a decidere è la distanza (src/tiles.ts)
	tiles.errorTarget = 2;
	// in memoria restano i tile di un paio di km² attorno, non tutti quelli visti dall'avvio
	tiles.lruCache.minSize = 400;
	tiles.lruCache.maxSize = 600;
	tiles.setCamera(camera);
	tiles.setResolutionFromRenderer(camera, renderer);

	// I 3D Tiles di geo.admin.ch usano la quota LN02 come quota ellissoidica:
	// si alzano dell'ondulazione del geoide per appoggiarli al terreno.
	tiles.group.matrixAutoUpdate = false;
	tiles.group.matrix.makeTranslation(0, frame.geoidOffset, 0).multiply(frame.ecefToLocal);
	tiles.group.matrixWorldNeedsUpdate = true;

	const lod = new BuildingLod(tiles, frame, lit, ortho);
	const backdrop = new Backdrop(frame, lit, ortho, { mid });

	// Nasconde gli edifici fuori dall'area del terreno e prepara il tile per lo shader.
	const box = new Box3();
	const center = new Vector3();
	const size = new Vector3();
	tiles.addEventListener('load-model', ({ scene, url }) => {
		// La scena del tile non è ancora figlia di tiles.group: il box è in ECEF.
		scene.updateMatrixWorld(true);
		box.setFromObject(scene);
		const c = box.getCenter(center).applyMatrix4(tiles.group.matrix);
		// sfera in coordinate della scena: distanza dalla camera e riflessi del lago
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
		const tile = scene.userData.lod as TileLod | undefined;
		if (tile) backdrop.attach(tileKey(url, BUILDINGS_URL), tile);
	});
	tiles.addEventListener('dispose-model', ({ scene }) => {
		const tile = scene.userData.lod as TileLod | undefined;
		if (tile) backdrop.detach(tile);
	});

	// Cornici, persiane e balconi veri sugli edifici vicini
	const facades = new Facades(tiles, lit, { range: facadeRange });

	return { tiles, lod, backdrop, facades };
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
