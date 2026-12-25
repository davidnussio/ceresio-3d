import { ACESFilmicToneMapping, Group, MathUtils, PerspectiveCamera, Scene, Timer, Vector3, WebGLRenderer } from 'three';
import { createAtmosphere } from './atmosphere';
import { createAtmospherePanel } from './atmospherePanel';
import { CITIES, cityUrl, currentCity, positionUrl, type UrlPosition, urlPositions } from './cities';
import { createBuildings, withNearbyBuildingsOnly } from './buildings';
import { BuildingCollider } from './collision';
import { NavigatorControls } from './controls';
import { dataUrl, decodeHeights, GeoFrame, type Meta } from './geo';
import { createGraphics, reference } from './graphics';
import { Minimap } from './minimap';
import { UserModel } from './model';
import { createOcclusion } from './occlusion';
import { Ortho } from './ortho';
import { PathTour, STYLES, type TourStyle } from './path';
import { createPost } from './post';
import { createResolution } from './resolution';
import { buildTerrain } from './terrain';
import { analyzeTerrain, loadLod } from './terrainLod';
import { isTouchDevice, pressKey, TouchControls } from './touch';
import { createTrees } from './trees';
import { createLake } from './water';
import './style.css';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const EXPOSURE = 0.85;
// Piano vicino della camera: 30 cm fino a NEAR_FREE_HEIGHT dal suolo (lì si passa accanto a muri e
// alberi), poi l'1% della quota in più. La precisione della profondità cresce con il piano vicino.
const NEAR_MIN = 0.3;
const NEAR_MAX = 100;
const NEAR_FREE_HEIGHT = 150;
/**
 * Ordine di disegno, dal più vicino al più lontano: ogni pixel coperto da un edificio o da un albero
 * risparmia lo shader del terreno che ci starebbe dietro, e il cielo si calcola solo dove si vede.
 * Vale per gruppi: dentro un gruppo three.js ordina per materiale e poi per distanza.
 */
const ORDER = { buildings: -30, trees: -20, backdrop: -10, lake: -7, terrain: -5 };
/** All'avvio la scena si mostra quando attorno alla camera c'è tutto, ma non si aspetta più di così. */
const SETTLE_MAX_MS = 8000;
const loading = $('loading');
const loadingText = $('loading-text');
const status = $('status');

const city = currentCity();
// Punti di interesse della città sui tasti 1 – 5
const PLACES = Object.fromEntries(city.places.map((p, i) => [`Digit${i + 1}`, p]));

/** Titolo, aiuto e selettore della città. */
function setupCityUi() {
	document.title = `${city.name} 3D`;
	$('help-title').textContent = `${city.name} 3D`;
	$('help-places').textContent = city.places.map((p) => p.short).join(' · ');
	const picker = $('city');
	for (const c of CITIES) {
		const link = document.createElement('a');
		link.textContent = c.name;
		link.href = cityUrl(c);
		if (c === city) link.setAttribute('aria-current', 'page');
		picker.appendChild(link);
	}
}

async function main() {
	setupCityUi();
	loadingText.textContent = `Carico il terreno di ${city.name}…`;
	const dataDir = `data/${city.id}/`;
	// meta.json e quote partono da index.html, prima che arrivi questo codice; qui solo se la città è un'altra
	const early = (window as { __early?: { id: string; meta: Promise<Response>; terrain: Promise<Response> } }).__early;
	const request = (file: 'meta' | 'terrain', name: string) => (early?.id === city.id ? early[file] : fetch(dataUrl(dataDir, name)));
	const terrainRes = request('terrain', 'terrain.dem');
	const lodRes = fetch(dataUrl(dataDir, 'terrain.lod'));
	const metaRes = await request('meta', 'meta.json');
	if (!metaRes.ok) throw new Error(`Dati di ${city.name} mancanti: esegui "pnpm prepare-data"`);
	const meta = (await metaRes.json()) as Meta;
	if (!meta.terrain || !meta.backdrop || !meta.overviewKm) throw new Error(`Dati di ${city.name} in un formato vecchio: esegui "pnpm prepare-data"`);
	const heights = await decodeHeights(await terrainRes, meta);
	performance.mark('dati');
	const frame = new GeoFrame(meta, heights, dataDir);

	// L'antialiasing lo fa il buffer HDR della resa finale (MSAA, src/post.ts), non il canvas.
	// Profondità standard, non logaritmica: quella logaritmica scrive la profondità nel fragment shader
	// e impedisce alla GPU di scartare in anticipo i pixel nascosti, che qui costano (ombre, ortofoto).
	// In cambio il piano vicino sale con la quota (vedi NEAR_*): a 30 cm fissi, da 7 km il buffer
	// distingue solo scarti di una decina di metri e il lago coprirebbe la città bassa.
	// Smartphone e tablet: meno pixel e ombre più leggere, per GPU e batteria.
	const handheld = isTouchDevice();
	const renderer = new WebGLRenderer({ antialias: false });
	renderer.setPixelRatio(Math.min(devicePixelRatio, handheld ? 1.5 : 2));
	renderer.setSize(innerWidth, innerHeight);
	renderer.toneMapping = ACESFilmicToneMapping;
	renderer.toneMappingExposure = EXPOSURE;
	$('app').appendChild(renderer.domElement);

	const scene = new Scene();
	const camera = new PerspectiveCamera(65, innerWidth / innerHeight, NEAR_MIN, 60000);

	// Cielo, sole con ombre, luce ambiente e foschia
	const atmosphere = createAtmosphere(scene, camera, renderer, {
		shadowMapSize: handheld ? 1024 : 2048,
		baseLevel: city.baseLevel,
		slowShadows: handheld,
	});
	const { lit } = atmosphere;

	// Ortofoto: vista d'insieme più finestre ad alta risoluzione attorno alla camera
	const ortho = new Ortho(frame, renderer);

	// Terreno, con livelli di dettaglio
	const t0 = performance.now();
	let lod = await loadLod(lodRes, meta);
	if (!lod) {
		console.warn('terrain.lod manca o non corrisponde: calcolo qui i livelli del terreno (esegui "pnpm prepare-data")');
		lod = analyzeTerrain(heights, meta);
	}
	const terrain = buildTerrain(frame, renderer, lit, ortho, lod, city.lakeLevel);
	terrain.group.renderOrder = ORDER.terrain;
	scene.add(terrain.group);
	console.info(`terreno costruito in ${Math.round(performance.now() - t0)} ms`);
	performance.mark('terreno');

	// Edifici e alberi: il fondale di tutta l'area, più da vicino i tile completi e gli elementi di facciata
	// (su smartphone e tablet gli elementi di facciata si fermano più vicino, e così il livello a 1 m del fondale)
	const { tiles: buildings, lod: buildingLod, backdrop, facades } = createBuildings(frame, camera, renderer, lit, ortho, handheld ? { facadeRange: 80, mid: 1300 } : undefined);
	buildings.group.renderOrder = facades.group.renderOrder = ORDER.buildings;
	backdrop.group.renderOrder = ORDER.backdrop;
	scene.add(buildings.group, facades.group, backdrop.group);
	// (su smartphone e tablet i livelli dettagliati degli alberi si fermano prima e fanno ombra solo i più vicini:
	// lì costano i vertici, e in un bosco gli alberi sono la parte più pesante della scena)
	const trees = createTrees(frame, camera, renderer, lit, ortho, handheld ? { farShadows: false } : undefined);
	trees.group.renderOrder = ORDER.trees;
	scene.add(trees.group);
	for (const group of [buildings.group, trees.group, facades.group, backdrop.group]) {
		group.addEventListener('childadded', atmosphere.invalidate);
		group.addEventListener('childremoved', atmosphere.invalidate);
	}

	// Lago (se la città ne ha uno): nel riflesso solo gli edifici e gli alberi vicini alla camera
	const lake =
		city.lakeLevel === undefined
			? undefined
			: createLake(frame, lod, city.lakeLevel, atmosphere.sun, true, renderer.capabilities.getMaxAnisotropy(), (render) =>
					withNearbyBuildingsOnly(buildings, camera.position, 600, () =>
						backdrop.withNearbyOnly(camera.position, 600, () =>
							trees.withNearbyOnly(camera.position, 500, () => {
								// cornici e ringhiere nel riflesso non si distinguono
								const shown = facades.group.visible;
								facades.group.visible = false;
								try {
									render();
								} finally {
									facades.group.visible = shown;
								}
							}),
						),
					),
					handheld ? 512 : 1024,
					handheld ? 0.04 : 0,
				);
	if (lake) {
		// in un gruppo, per l'ordine di disegno: prima del terreno, che sotto il lago ha solo il fondale
		const lakeGroup = new Group();
		lakeGroup.renderOrder = ORDER.lake;
		lakeGroup.add(lake.mesh);
		scene.add(lakeGroup);
		atmosphere.bindWater(lake.mesh.material.uniforms);
	}

	// Pannello per ora del giorno, meteo e foschia (tasto L)
	const graphics = createGraphics(handheld);

	// Resa finale in HDR: alone leggero sui riflessi del sole, poi tone mapping (src/post.ts)
	const post = createPost(renderer, scene, camera);
	const skyPanel = createAtmospherePanel(atmosphere, graphics, post);
	const occlusion = import.meta.env.DEV ? createOcclusion(frame, city.lakeLevel ?? -Infinity, terrain.group, backdrop.group, trees.group) : null;
	if (occlusion) occlusion.enabled = new URLSearchParams(location.search).get('occlusion') === '1';
	const resizePost = () => post.setSize(innerWidth, innerHeight, renderer.getPixelRatio());
	resizePost();

	// Risoluzione adattiva: meno pixel quando la scheda grafica non tiene i 60 frame al secondo
	const maxPixelRatio = renderer.getPixelRatio();
	const resolution = createResolution(renderer, maxPixelRatio, (ratio) => {
		renderer.setPixelRatio(ratio);
		resizePost();
		buildings.setResolutionFromRenderer(camera, renderer);
	});

	const collider = new BuildingCollider(buildings);
	const controls = new NavigatorControls(camera, renderer.domElement, frame);
	controls.collider = collider;
	const minimap = new Minimap(frame, camera, controls, (e, n) => {
		// stessa altezza dal suolo e stessa direzione di vista
		const agl = camera.position.y - frame.groundY(camera.position.x, camera.position.z);
		const up = controls.mode === 'cammina' ? 1.7 : Math.max(agl, 60);
		controls.teleport(e, n, up, MathUtils.radToDeg(controls.yaw), MathUtils.radToDeg(controls.pitch));
		flash(`E ${Math.round(e).toLocaleString('de-CH')} · N ${Math.round(n).toLocaleString('de-CH')}`);
	}, city.name);

	ortho.onOverview((image, part) => minimap.setOverview(image, part));

	// Percorso disegnato a clic (tasto P)
	const tourPanel = $('tour');
	const tourInfo = $('tour-info');
	const tourActions = $('tour-actions');
	let tourState = '';
	const touchUi = () => document.body.classList.contains('touch');
	const tour = new PathTour(camera, renderer.domElement, frame, controls, collider, flash, () => {
		tourPanel.classList.toggle('show', tour.active);
		if (!tour.active) {
			tourState = '';
			return;
		}
		// pulsanti: si ricostruiscono solo al cambio di stato o di modalità, non a ogni frame
		const speedButtons =
			'<span class="group" role="group" aria-label="Velocità">' +
			'<button data-key="NumpadSubtract" title="Più lento (−)" aria-label="Più lento">−</button>' +
			'<button data-key="NumpadAdd" title="Più veloce (+)" aria-label="Più veloce">+</button></span>';
		if (`${tour.state}/${tour.style}` !== tourState) {
			tourState = `${tour.state}/${tour.style}`;
			const styles = (Object.keys(STYLES) as TourStyle[])
				.map((st, i) => {
					const [icon, ...words] = STYLES[st].label.split(' ');
					return `<button data-key="Digit${i + 1}" title="${STYLES[st].label} (${i + 1})" aria-pressed="${st === tour.style}">${icon}<span>${words.join(' ')}</span></button>`;
				})
				.join('');
			tourActions.innerHTML =
				tour.state === 'drawing'
					? `<span class="group" role="group" aria-label="Modalità">${styles}</span>${speedButtons}` +
						'<span class="group"><button data-key="Backspace">↶ Togli</button><button data-key="Delete">Svuota</button></span>' +
						'<span class="group"><button data-key="Enter" class="go">▶ Parti</button><button data-key="Escape" aria-label="Esci">✕</button></span>'
					: `<button data-key="Space">⏯ Pausa</button>${speedButtons}<button data-key="KeyP">✕ Esci</button>`;
		}
		const km = (tour.lengthMeters / 1000).toFixed(2);
		if (tour.state === 'drawing') {
			tourInfo.innerHTML =
				`<b>✏️ Disegna il percorso</b> ${tour.pointCount} punti · ${km} km · ${tour.styleLabel} a ${Math.round(tour.speedKmh)} km/h` +
				(touchUi()
					? '<small>tocca per aggiungere un punto · trascina per spostare · pizzica per lo zoom</small>'
					: '<small>clic aggiungi · Backspace togli · Canc svuota · 1 2 3 modalità · − + velocità · WASD sposta · rotella zoom · Invio parti · H nascondi info · Esc/P esci</small>');
		} else {
			const pct = Math.round(tour.progress * 100);
			tourInfo.innerHTML =
				`<b>${tour.state === 'paused' ? '⏸' : '▶'} ${tour.styleLabel}</b> ${pct}% di ${km} km · ${Math.round(tour.speedKmh)} km/h` +
				`<div class="bar"><i style="width:${pct}%"></i></div>` +
				(touchUi()
					? '<small>pizzica per la velocità · trascina per guardarti intorno · joystick per il controllo libero</small>'
					: '<small>Spazio pausa · − + o rotella velocità · trascina per guardarti intorno · WASD/Esc controllo libero · H nascondi info · P esci</small>');
		}
	}, city.id === 'lugano' ? 'lugano3d.percorso' : `lugano3d.percorso.${city.id}`);
	scene.add(tour.group);

	// Modello dell'utente: un file .glb trascinato sulla pagina o scelto con O
	const model = new UserModel(camera, frame, collider, lit, flash, atmosphere.invalidate);
	scene.add(model.group);

	const go = (code: string) => {
		const p = PLACES[code];
		controls.teleport(p.e, p.n, p.up, p.yaw, p.pitch);
		flash(p.name);
	};
	const coords = (e: number, n: number) => `E ${Math.round(e).toLocaleString('de-CH')} · N ${Math.round(n).toLocaleString('de-CH')}`;
	// Si parte dal punto scritto nell'indirizzo (?e=…&n=…), altrimenti dal secondo luogo della città
	const stops = urlPositions();
	const start = stops[0];
	const inside = stops.every((p) => frame.contains(p.e, p.n));
	if (start && inside) {
		// senza quota: in volo sopra il punto; con una quota sotto il terreno: in piedi sul terreno
		const up = start.quota === undefined ? 150 : Math.max(start.quota - frame.heightAt(start.e, start.n), 1.7);
		controls.teleport(start.e, start.n, up, -start.rotta, MathUtils.clamp(start.incl, -88, 88));
		if (up < 3) controls.mode = 'cammina';
		flash(coords(start.e, start.n));
	} else {
		go('Digit2');
		if (start) flash(`Coordinate fuori dall'area di ${city.name}`);
	}
	// Più punti: sono un percorso dalla partenza all'arrivo, mostrato dall'alto e pronto a partire
	if (stops.length > 1 && inside) {
		tour.setRoute(stops);
		tour.startDrawing();
		flash(`Percorso dal link: ${stops.length} punti · Invio per partire`);
	}
	// Punti del link in costruzione: C ricomincia da qui, Maiusc+C aggiunge questo punto
	const linkStops: Required<UrlPosition>[] = [];
	/** Copia negli appunti il link che riapre la scena qui, con la stessa vista; con `add` aggiunge il punto ai precedenti. */
	const copyPosition = (add = false) => {
		if (tour.active) return;
		const { e, n } = frame.toLV95(camera.position.x, camera.position.z);
		const agl = camera.position.y - frame.groundY(camera.position.x, camera.position.z);
		if (!add) linkStops.length = 0;
		linkStops.push({
			e,
			n,
			quota: frame.heightAt(e, n) + agl,
			rotta: ((MathUtils.radToDeg(-controls.yaw) % 360) + 360) % 360,
			incl: MathUtils.radToDeg(controls.pitch),
		});
		const done = linkStops.length > 1 ? `Link copiato · percorso di ${linkStops.length} punti` : `Link copiato · ${coords(e, n)}`;
		const failed = () => flash('Copia non riuscita');
		// gli appunti ci sono solo su https o localhost
		if (navigator.clipboard) navigator.clipboard.writeText(positionUrl(linkStops)).then(() => flash(done), failed);
		else failed();
	};

	// Controlli touch: joystick, sguardo a un dito, pizzico, ▲ ▼ e menu
	const touch = new TouchControls(renderer.domElement, {
		look(dx, dy) {
			if (tour.state === 'drawing') tour.pan(dx, dy);
			else if (tour.active) tour.look(dx, dy, 0.005);
			else controls.look(dx, dy, 0.005);
		},
		pinch(f) {
			if (tour.state === 'drawing') tour.zoom(1 / f);
			else if (tour.active) tour.scaleSpeed(f);
			else {
				controls.scaleSpeed(f);
				flash(`Velocità ${Math.round(controls.baseSpeed * 3.6)} km/h`);
			}
		},
		moveStart() {
			// come WASD: il joystick interrompe la corsa e restituisce il controllo libero
			if (tour.state === 'running' || tour.state === 'paused') pressKey('KeyW');
		},
	});
	touch.setMenu([
		{ label: '✈︎ Volo / 🚶 a piedi', action: () => pressKey('KeyG') },
		...Object.entries(PLACES).map(([code, p]) => ({ label: `📍 ${p.name}`, action: () => !tour.active && go(code) })),
		{ label: '🗺 Mappa grande', action: () => pressKey('KeyM') },
		{ label: '🔗 Copia link a questo punto', action: () => copyPosition() },
		{ label: '➕ Aggiungi questo punto al link', action: () => copyPosition(true) },
		{ label: '✏️ Disegna un percorso', action: () => pressKey('KeyP') },
		{ label: '🏢 Edifici sì / no', action: () => pressKey('KeyB') },
		{ label: '🧍 Carica un modello .glb', action: () => model.pick() },
		{ label: '🌤 Luce, meteo e grafica', action: () => skyPanel.toggle() },
		...CITIES.filter((c) => c !== city).map((c) => ({ label: `🏙 Vai a ${c.name}`, action: () => location.assign(cityUrl(c)) })),
		{ label: '👁 Info sì / no', action: () => pressKey('KeyH') },
		{
			label: '❔ Aiuto',
			action: () => {
				document.body.classList.remove('no-info');
				$('help').classList.toggle('hidden');
			},
		},
	]);
	touch.whenEnabled(() => {
		$('help').classList.add('hidden');
		minimap.resize();
	});

	window.addEventListener('keydown', (e) => {
		// H vale sempre, anche nel percorso: nasconde o mostra aiuto, barra di stato e pannello del percorso
		if (e.code === 'KeyH' && (e.target as HTMLElement)?.tagName !== 'INPUT') {
			const hide = document.body.classList.toggle('no-info');
			flash(hide ? 'Info nascoste · H per mostrarle' : 'Info visibili');
			return;
		}
		if (tour.active) return; // durante il percorso valgono solo i suoi tasti
		if (PLACES[e.code]) go(e.code);
		if (e.code === 'KeyB') {
			buildings.group.visible = backdrop.group.visible = !buildings.group.visible;
			atmosphere.invalidate();
			flash(buildings.group.visible ? 'Edifici visibili' : 'Edifici nascosti');
		}
		if (e.code === 'KeyN') {
			collider.enabled = !collider.enabled;
			flash(collider.enabled ? 'Collisione edifici attiva' : 'Attraversa edifici');
		}
		if (e.code === 'KeyG') flash(controls.mode === 'volo' ? 'Modalità volo' : 'Modalità cammina');
		// modello dell'utente: O lo sceglie, J lo porta nel punto guardato (tenuto premuto lo fa seguire lo sguardo), K cambia animazione
		if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
			if (e.code === 'KeyO') model.pick();
			if (e.code === 'KeyJ') model.follow(true);
			if (e.code === 'KeyK') model.nextClip();
			if (e.code === 'KeyC') copyPosition(e.shiftKey);
		}
	});
	window.addEventListener('keyup', (e) => {
		if (e.code === 'KeyJ') model.follow(false);
	});
	window.addEventListener('blur', () => model.follow(false));
	document.addEventListener('pointerlockchange', () => {
		document.body.classList.toggle('locked', controls.locked);
	});

	window.addEventListener('resize', () => {
		camera.aspect = innerWidth / innerHeight;
		camera.updateProjectionMatrix();
		renderer.setSize(innerWidth, innerHeight);
		resizePost();
		atmosphere.resize();
		buildings.setResolutionFromRenderer(camera, renderer);
	});

	if (import.meta.env.DEV)
		Object.assign(window, {
			app: { graphics, occlusion, scene, camera, renderer, terrain, buildings, buildingLod, backdrop, facades, frame, controls, collider, tour, atmosphere, ortho, trees, lake, post, model, resolution },
		});
	loadingText.textContent = 'Carico edifici e alberi…';
	performance.mark('scena');

	// Timer al posto di Clock (deprecato da r183): collegato al documento, riparte da zero quando la
	// scheda torna visibile, così al ritorno non arriva un passo di molti secondi
	const timer = new Timer();
	timer.connect(document);
	const view = new Vector3();
	let statusTimer = 0;
	let firstFrame = false;
	let revealed = false;
	let quietFrames = 0; // frame di fila senza tile vicini in arrivo né finestre da preparare
	let tilesSettled: (() => void) | null = null;
	// MSAA 2× serve solo a Bilanciato: il suo buffer si prepara solo se è il profilo scelto.
	const warmup = graphics.mode === 'balanced' ? (['performance', 'balanced', 'quality'] as const) : (['performance', 'quality'] as const);
	let warm = 0;
	let active = graphics.active;
	let compact = graphics.compact;
	const frameLoop = (timestamp?: number) => {
		const began = performance.now();
		resolution.begin();
		const dt = timer.update(timestamp).getDelta();
		controls.analog.forward = touch.move.y;
		controls.analog.right = touch.move.x;
		controls.analog.up = touch.vertical;
		if (tour.active) tour.update(dt);
		else controls.update(dt);
		const height = camera.position.y - frame.groundY(camera.position.x, camera.position.z);
		const near = MathUtils.clamp(NEAR_MIN + (height - NEAR_FREE_HEIGHT) * 0.01, NEAR_MIN, NEAR_MAX);
		// solo a scatti del 5%: le ombre a cascata vanno ricalcolate a ogni cambio di proiezione
		if (Math.abs(near - camera.near) > camera.near * 0.05 || (near === NEAR_MIN && camera.near !== NEAR_MIN)) {
			camera.near = near;
			camera.updateProjectionMatrix();
			atmosphere.resize();
		}
		model.update(dt);
		camera.updateMatrixWorld();
		const moved = revealed && graphics.update(camera, dt, resolution.ratio > maxPixelRatio - 1e-6);
		// Compila anche FXAA e prepara i buffer mentre la scena è coperta.
		const prewarm = !revealed && !reference && warm < warmup.length;
		post.select(prewarm ? warmup[warm++] : graphics.active);
		if (active !== graphics.active || compact !== graphics.compact) {
			resolution.profileChanged();
			active = graphics.active;
			compact = graphics.compact;
		}
		if (!reference) trees.profile(graphics.compact, post.samples > 0, dt);
		skyPanel.syncProfile();
		if (terrain.update(camera, innerHeight, renderer.getPixelRatio(), dt)) atmosphere.invalidate();
		buildings.update();
		if (backdrop.update(camera.position, dt)) atmosphere.invalidate();
		// prima che la scena si veda, le finestre degli edifici vicini si preparano tutte insieme
		if (buildingLod.update(camera.position, dt, revealed ? 0 : 30)) atmosphere.invalidate();
		if (facades.update(camera.position)) atmosphere.invalidate();
		if (trees.update()) atmosphere.invalidate();
		if (tilesSettled) {
			// stato della libreria dei tile: la radice è arrivata e non c'è niente in coda, in arrivo o in lettura
			const { root, stats } = buildings as unknown as { root: unknown; stats: { downloading: number; parsing: number; queued?: number } };
			const busy = !root || stats.downloading + stats.parsing + (stats.queued ?? 0) > 0 || buildingLod.pendingWalls > 0 || facades.pending;
			quietFrames = busy ? 0 : quietFrames + 1;
			if (quietFrames > 3) {
				tilesSettled();
				tilesSettled = null;
			}
		}
		const changed = atmosphere.update(dt, model.animatedMeshes);
		lake?.update(dt, changed);
		const here = frame.toLV95(camera.position.x, camera.position.z);
		camera.getWorldDirection(view);
		ortho.update(dt, here.e, here.n, view.x, -view.z, height);
		// il riflesso del lago prima della scena, non a metà
		lake?.reflect(renderer, scene, camera);
		if (occlusion) occlusion.render(camera.position, post.render);
		else post.render();
		resolution.end(performance.now() - began, moved, graphics.allowLower || !moved);
		if (!firstFrame) {
			firstFrame = true;
			performance.mark('primo-frame');
		}
		minimap.update();

		statusTimer -= dt;
		if (statusTimer <= 0) {
			statusTimer = 0.15;
			const { e, n } = frame.toLV95(camera.position.x, camera.position.z);
			const ground = frame.heightAt(e, n);
			const agl = camera.position.y - frame.groundY(camera.position.x, camera.position.z);
			const heading = (((-controls.yaw * 180) / Math.PI) % 360 + 360) % 360;
			const speed = controls.velocity.length() * 3.6;
			status.innerHTML =
				`<b>${tour.active ? '🧭 Percorso' : controls.mode === 'volo' ? '✈︎ Volo' : '🚶 Cammina'}</b>` +
				`<span>E ${Math.round(e).toLocaleString('de-CH')} · N ${Math.round(n).toLocaleString('de-CH')}</span>` +
				`<span>Quota ${Math.round(ground + agl)} m · ${Math.round(agl)} m dal suolo</span>` +
				`<span>Rotta ${Math.round(heading)}° · ${Math.round(speed)} km/h (base ${Math.round(controls.baseSpeed * 3.6)})</span>`;
		}
	};
	renderer.setAnimationLoop(frameLoop);
	// in sviluppo: permette di far avanzare i frame a mano (una scheda nascosta ne riceve uno al secondo)
	if (import.meta.env.DEV) Object.assign((window as unknown as { app: object }).app, { frameLoop });

	// La scena gira già, dietro la schermata di avvio, e si mostra quando attorno alla camera c'è tutto:
	// il fondale degli edifici, gli alberi a portata, i tile completi dei dintorni con le loro finestre.
	// Così il primo sguardo è sulla città intera, non su un terreno che si riempie.
	const marked = (name: string, promise: Promise<void>) => promise.then(() => void performance.mark(name));
	await Promise.race([
		Promise.all([
			marked('fondale', backdrop.whenSettled()),
			marked('alberi', trees.whenSettled()),
			marked('tile-vicini', new Promise<void>((resolve) => (tilesSettled = resolve))),
		]),
		new Promise((resolve) => setTimeout(resolve, SETTLE_MAX_MS)),
	]);
	tilesSettled = null;
	revealed = true;
	backdrop.reveal();
	trees.reveal();
	resolution.start();
	loading.classList.add('done');
	performance.mark('pronta');
}

let flashTimer = 0;
function flash(text: string) {
	const el = $('flash');
	el.textContent = text;
	el.classList.add('show');
	clearTimeout(flashTimer);
	flashTimer = window.setTimeout(() => el.classList.remove('show'), 1600);
}

main().catch((err) => {
	console.error(err);
	loadingText.textContent = String(err.message ?? err);
	loading.classList.add('error');
});
