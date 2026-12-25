// Quote fuori dalla Svizzera. swissALTI3D ha solo i km² che toccano il territorio svizzero: dove un'area
// comprende un pezzo d'Italia (a Lugano la Valsolda, la Val Cavargna e la sponda sud del ramo di Porlezza)
// le quote vengono dal Copernicus DEM GLO-30, un secondo d'arco di passo (circa 30 × 21 m a questa
// latitudine), pubblico su AWS: https://registry.opendata.aws/copernicus-dem/
// È un modello della superficie, non del terreno: nei boschi sta sulle chiome, qualche metro più in alto.
// Per un versante visto da chilometri di distanza non conta; lo scarto lungo il confine dei dati lo assorbe
// chi lo usa (vedi fillHoles in prepare-data.mjs).

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fromUrl } from 'geotiff';

const BASE = 'https://copernicus-dem-30m.s3.amazonaws.com';
const PER_DEGREE = 3600;
const MARGIN = 4; // nodi in più attorno al rettangolo: l'interpolazione cubica ne legge due per lato

const pad = (value, digits) => String(Math.abs(value)).padStart(digits, '0');
const tileName = (lat, lon) => `Copernicus_DSM_COG_10_${lat < 0 ? 'S' : 'N'}${pad(lat, 2)}_00_${lon < 0 ? 'W' : 'E'}${pad(lon, 3)}_00_DEM`;

/**
 * Le quote del rettangolo (gradi WGS84) in una griglia sola, e la funzione che le legge in un punto.
 * Dei file, un grado per lato e 40 MB l'uno, si scaricano solo i blocchi che servono; la griglia
 * ritagliata resta in `cache`.
 */
export async function loadCopernicus({ lon0, lat0, lon1, lat1 }, cache) {
	// nodi a secondi d'arco interi, come i centri dei pixel dei file: colonna 0 a ovest, riga 0 a sud
	const i0 = Math.floor(lon0 * PER_DEGREE) - MARGIN;
	const j0 = Math.floor(lat0 * PER_DEGREE) - MARGIN;
	const cols = Math.ceil(lon1 * PER_DEGREE) + MARGIN - i0 + 1;
	const rows = Math.ceil(lat1 * PER_DEGREE) + MARGIN - j0 + 1;
	const file = `${cache}/copernicus/${i0}_${j0}_${cols}x${rows}.f32`;
	let grid;
	try {
		const bytes = await readFile(file);
		grid = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
	} catch {
		grid = new Float32Array(cols * rows).fill(NaN);
		// un file copre le longitudini da un grado intero al successivo escluso, e le latitudini dal grado
		// intero escluso a quello sopra compreso
		for (let lat = Math.ceil(j0 / PER_DEGREE) - 1; lat * PER_DEGREE < j0 + rows - 1; lat++)
			for (let lon = Math.floor(i0 / PER_DEGREE); lon * PER_DEGREE <= i0 + cols - 1; lon++) {
				const name = tileName(lat, lon);
				const image = await (await fromUrl(`${BASE}/${name}/${name}.tif`)).getImage();
				const [ox, oy] = image.getOrigin();
				const [rx, ry] = image.getResolution();
				if (Math.abs(rx * PER_DEGREE - 1) > 1e-6 || Math.abs(ry * PER_DEGREE + 1) > 1e-6) throw new Error(`${name}: passo inatteso (${rx}, ${ry})`);
				const west = Math.round((ox + rx / 2) * PER_DEGREE); // secondo d'arco del primo pixel
				const north = Math.round((oy + ry / 2) * PER_DEGREE);
				const x0 = Math.max(0, i0 - west);
				const x1 = Math.min(image.getWidth(), i0 + cols - west);
				const y0 = Math.max(0, north - (j0 + rows - 1));
				const y1 = Math.min(image.getHeight(), north - j0 + 1);
				if (x0 >= x1 || y0 >= y1) continue;
				const [data] = await image.readRasters({ window: [x0, y0, x1, y1] });
				for (let y = y0; y < y1; y++)
					for (let x = x0; x < x1; x++) grid[(north - y - j0) * cols + (west + x - i0)] = data[(y - y0) * (x1 - x0) + (x - x0)];
				console.log(`  Copernicus ${name}: ${x1 - x0}×${y1 - y0} nodi`);
			}
		if (grid.some(Number.isNaN)) throw new Error('Copernicus DEM: il rettangolo non è coperto per intero');
		await mkdir(`${cache}/copernicus`, { recursive: true });
		await writeFile(file, new Uint8Array(grid.buffer));
	}

	// Catmull-Rom: con l'interpolazione bilineare, a 2 m di passo si vedrebbero le facce dei pixel da 30 m
	const weights = (t) => [((-t + 2) * t - 1) * t * 0.5, ((3 * t - 5) * t * t + 2) * 0.5, ((-3 * t + 4) * t + 1) * t * 0.5, (t - 1) * t * t * 0.5];
	return (lon, lat) => {
		const fx = lon * PER_DEGREE - i0;
		const fy = lat * PER_DEGREE - j0;
		const x = Math.min(Math.max(Math.floor(fx), 1), cols - 3);
		const y = Math.min(Math.max(Math.floor(fy), 1), rows - 3);
		const wx = weights(fx - x);
		const wy = weights(fy - y);
		let height = 0;
		for (let j = 0; j < 4; j++) {
			const row = (y - 1 + j) * cols + x - 1;
			height += wy[j] * (grid[row] * wx[0] + grid[row + 1] * wx[1] + grid[row + 2] * wx[2] + grid[row + 3] * wx[3]);
		}
		return height;
	};
}
