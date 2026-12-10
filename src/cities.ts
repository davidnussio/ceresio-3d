/** Punto di interesse (LV95): altezza sul terreno, yaw in gradi (0 = nord, 90 = ovest, -90 = est). */
export interface Place {
	name: string;
	/** Nome breve per l'aiuto (tasti 1 – 5). */
	short: string;
	e: number;
	n: number;
	up: number;
	yaw: number;
	pitch?: number;
}

export interface City {
	id: string;
	name: string;
	/** Quota LN02 della superficie del lago; senza lago niente acqua. */
	lakeLevel?: number;
	/** Quota LN02 del fondovalle: da qui la foschia si dirada salendo. */
	baseLevel: number;
	/** Punti di interesse, tasti 1 – 5 nell'ordine. Il secondo è quello di partenza. */
	places: Place[];
}

// L'area di ogni città (LV95) sta in scripts/prepare-data.mjs e arriva con meta.json.
export const CITIES: City[] = [
	{
		id: 'lugano',
		name: 'Lugano',
		// In swissALTI3D il Ceresio è piatto a 270.5 m e le rive partono da circa 271.2 m: l'acqua sta in
		// mezzo, così copre il lago e il terreno più alto la nasconde da solo, senza bisogno di una maschera.
		lakeLevel: 270.75,
		baseLevel: 270,
		places: [
			{ name: 'Palazzo Civico dal lago', short: 'Dal lago', e: 2717230, n: 1095640, up: 4, yaw: 10, pitch: 4 },
			{ name: 'Lungolago dall’alto', short: 'Lungolago', e: 2717600, n: 1096900, up: 180, yaw: 170, pitch: -15 },
			{ name: 'Monte San Salvatore', short: 'San Salvatore', e: 2716920, n: 1092830, up: 30, yaw: -5, pitch: -14 },
			{ name: 'Monte Brè', short: 'Brè', e: 2719960, n: 1096460, up: 25, yaw: 110, pitch: -14 },
			{ name: 'Vista d’insieme', short: 'Panorama', e: 2718000, n: 1091500, up: 1400, yaw: 0, pitch: -35 },
		],
	},
	{
		id: 'bellinzona',
		name: 'Bellinzona',
		baseLevel: 230,
		places: [
			{ name: 'Cortile di Castelgrande', short: 'Cortile', e: 2722250, n: 1116955, up: 1.7, yaw: -105, pitch: 6 },
			{ name: 'Castelgrande e Montebello', short: 'Castelgrande', e: 2721950, n: 1117020, up: 60, yaw: -100, pitch: -6 },
			{ name: 'Città e castelli dall’alto', short: 'Dall’alto', e: 2721300, n: 1116700, up: 330, yaw: -82, pitch: -14 },
			{ name: 'Castello di Sasso Corbaro', short: 'Sasso Corbaro', e: 2722930, n: 1116430, up: 30, yaw: 55, pitch: -14 },
			{ name: 'Vista d’insieme', short: 'Panorama', e: 2722000, n: 1112800, up: 1400, yaw: 0, pitch: -30 },
		],
	},
];

/** Città scelta con `?citta=` nell'indirizzo; Lugano se manca o è sconosciuta. */
export function currentCity(): City {
	const id = new URLSearchParams(location.search).get('citta');
	return CITIES.find((c) => c.id === id) ?? CITIES[0];
}

/** Indirizzo della pagina con un'altra città. */
export function cityUrl(city: City): string {
	const url = new URL(location.href);
	url.searchParams.set('citta', city.id);
	return url.pathname + url.search;
}
