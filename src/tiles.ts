import { TilesRenderer } from '3d-tiles-renderer';
import { GLTFExtensionsPlugin, ImplicitTilingPlugin, UpdateOnChangePlugin } from '3d-tiles-renderer/plugins';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';

/** Un solo decoder Draco (e un solo gruppo di worker), anche se i tileset fossero più d'uno. */
let draco: DRACOLoader | undefined;

/** Estensioni del tileset che la libreria sa leggere. */
const SUPPORTED_EXTENSIONS = new Set(['3DTILES_content_gltf', '3DTILES_ellipsoid', '3DTILES_implicit_tiling', '3DTILES_batch_table_hierarchy']);

/** Fin dove caricare i tile: entro `within` metri dalla camera, ed entro `around` anche fuori dall'inquadratura. */
export interface NearOnly {
	within: number;
	around: number;
}

interface TileJson {
	contents?: unknown[];
	children?: TileJson[];
}
interface TilesetJson {
	asset: { version: string };
	extensionsRequired?: string[];
	root: TileJson;
}

/**
 * Funzioni 3D Tiles 1.1 usate dal tileset che qui non verrebbero disegnate. La suddivisione
 * implicita la legge ImplicitTilingPlugin, i metadati dei glTF GLTFExtensionsPlugin; i metadati
 * del tileset (schema, gruppi, statistiche) non servono al disegno.
 */
function unsupportedFeatures(json: TilesetJson) {
	const found = new Set<string>();
	for (const ext of json.extensionsRequired ?? []) if (!SUPPORTED_EXTENSIONS.has(ext)) found.add(`estensione ${ext}`);
	const stack = [json.root];
	for (let tile = stack.pop(); tile; tile = stack.pop()) {
		if (tile.contents) found.add('più contenuti per tile (contents)');
		if (tile.children) stack.push(...tile.children);
	}
	return [...found];
}

/**
 * La libreria avvisa a ogni tileset 1.1, qualunque cosa contenga. Qui l'avviso esce solo se il
 * tileset usa davvero qualcosa che non si sa leggere, e dice che cosa: quello swisstopo degli
 * edifici è 1.1 solo nel file radice, che rimanda a tileset 1.0.
 */
class Tiles extends TilesRenderer {
	/** Se c'è, il tileset si carica solo attorno alla camera: il resto lo mostra il fondale (src/backdrop.ts). */
	nearOnly: NearOnly | null = null;

	/**
	 * Il tileset ha solo foglie a dettaglio pieno e la libreria le caricherebbe tutte fin dove l'errore del
	 * nodo padre supera la soglia, cioè per chilometri. Qui un tile più lontano di `within` è come fuori
	 * dall'inquadratura: non si scarica. Uno entro `around` vale anche alle spalle, così girandosi è già lì.
	 */
	calculateTileViewError(tile: unknown, target: { inView: boolean; error: number; distanceFromCamera: number }) {
		const base = TilesRenderer.prototype as unknown as { calculateTileViewError(tile: unknown, target: unknown): void };
		base.calculateTileViewError.call(this, tile, target);
		const near = this.nearOnly;
		if (!near) return;
		if (target.distanceFromCamera > near.within) target.inView = false;
		else if (target.distanceFromCamera <= near.around) target.inView = true;
	}

	preprocessTileset(json: TilesetJson, url: string, parent: unknown = null) {
		const base = TilesRenderer.prototype as unknown as { preprocessTileset(json: TilesetJson, url: string, parent: unknown): void };
		const { asset } = json;
		const version = asset.version;
		if (!/^1\.[1-9]/.test(version)) return base.preprocessTileset.call(this, json, url, parent);
		const missing = unsupportedFeatures(json);
		if (missing.length) console.warn(`Tileset 3D Tiles ${version} con funzioni non supportate (${missing.join(', ')}): ${url}`);
		asset.version = '1.0';
		try {
			base.preprocessTileset.call(this, json, url, parent);
		} finally {
			asset.version = version;
		}
	}
}

/**
 * TilesRenderer pronto per i tileset swisstopo: glTF con Draco e metadati, suddivisione implicita
 * (3D Tiles 1.1) e nessun attraversamento dell'albero dei tile nei frame in cui la camera è ferma
 * e non è arrivato niente di nuovo.
 */
export function createTiles(url: string, nearOnly: NearOnly | null = null) {
	const tiles = new Tiles(url);
	tiles.nearOnly = nearOnly;
	draco ??= new DRACOLoader().setDecoderPath('draco/');
	tiles.registerPlugin(new GLTFExtensionsPlugin({ dracoLoader: draco, autoDispose: false }));
	tiles.registerPlugin(new ImplicitTilingPlugin());
	tiles.registerPlugin(new UpdateOnChangePlugin());
	return tiles;
}
