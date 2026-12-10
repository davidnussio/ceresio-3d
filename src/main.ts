import {
	ACESFilmicToneMapping,
	Clock,
	HalfFloatType,
	UnsignedByteType,
	MathUtils,
	PerspectiveCamera,
	Scene,
	Vector2,
	Vector3,
	WebGLRenderer,
	WebGLRenderTarget,
} from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { createAtmosphere } from './atmosphere';
import { createBuildings, withNearbyBuildingsOnly } from './buildings';
import { BuildingCollider } from './collision';
import { NavigatorControls } from './controls';
import { GeoFrame, type Meta } from './geo';
import { Minimap } from './minimap';
import { Ortho } from './ortho';
import { PathTour } from './path';
import { buildTerrain } from './terrain';
import { isTouchDevice, pressKey, TouchControls } from './touch';
import { createTrees } from './trees';
import { createLake } from './water';
import './style.css';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const EXPOSURE = 0.85;
const loading = $('loading');
const loadingText = $('loading-text');
const status = $('status');

// Punti di interesse (LV95): E, N, altezza sul terreno, yaw in gradi (0 = nord, 90 = ovest, -90 = est)
const PLACES: Record<string, { name: string; e: number; n: number; up: number; yaw: number; pitch?: number }> = {
	Digit1: { name: 'Palazzo Civico dal lago', e: 2717230, n: 1095640, up: 4, yaw: 10, pitch: 4 },
	Digit2: { name: 'Lungolago dall’alto', e: 2717600, n: 1096900, up: 180, yaw: 170, pitch: -15 },
	Digit3: { name: 'Monte San Salvatore', e: 2716920, n: 1092830, up: 30, yaw: -5, pitch: -14 },
	Digit4: { name: 'Monte Brè', e: 2719960, n: 1096460, up: 25, yaw: 110, pitch: -14 },
	Digit5: { name: 'Vista d’insieme', e: 2718000, n: 1091500, up: 1400, yaw: 0, pitch: -35 },
};

async function main() {
	loadingText.textContent = 'Carico il modello del terreno…';
	const [meta, buf] = await Promise.all([
		fetch('data/meta.json').then((r) => {
			if (!r.ok) throw new Error('Dati mancanti: esegui "pnpm prepare-data"');
			return r.json() as Promise<Meta>;
		}),
		fetch('data/terrain.bin').then((r) => r.arrayBuffer()),
	]);
	const frame = new GeoFrame(meta, new Float32Array(buf));

	// L'antialiasing lo fa il buffer HDR del compositore (MSAA), non il canvas.
	// Profondità standard, non logaritmica: quella logaritmica scrive la profondità nel fragment shader
	// e impedisce alla GPU di scartare in anticipo i pixel nascosti, che qui costano (ombre, ortofoto).
	// Con il piano vicino a 30 cm l'errore a 8 km resta sotto il pixel.
	// Smartphone e tablet: meno pixel e ombre più leggere, per GPU e batteria.
	const handheld = isTouchDevice();
	const renderer = new WebGLRenderer({ antialias: false });
	renderer.setPixelRatio(Math.min(devicePixelRatio, handheld ? 1.5 : 2));
	renderer.setSize(innerWidth, innerHeight);
	renderer.toneMapping = ACESFilmicToneMapping;
	renderer.toneMappingExposure = EXPOSURE;
	$('app').appendChild(renderer.domElement);

	const scene = new Scene();
	const camera = new PerspectiveCamera(65, innerWidth / innerHeight, 0.3, 60000);

	// Cielo, sole con ombre, luce ambiente e foschia
	const atmosphere = createAtmosphere(scene, camera, renderer, { shadowMapSize: handheld ? 1024 : 2048 });
	const { lit } = atmosphere;

	// Ortofoto: vista d'insieme più finestre ad alta risoluzione attorno alla camera
	const ortho = new Ortho(frame, renderer);

	// Terreno, con livelli di dettaglio
	const t0 = performance.now();
	const terrain = buildTerrain(frame, renderer, lit, ortho);
	scene.add(terrain.group);
	console.info(`terreno costruito in ${Math.round(performance.now() - t0)} ms`);

	// Edifici e alberi
	const { tiles: buildings, lod: buildingLod } = createBuildings(frame, camera, renderer, lit, ortho);
	scene.add(buildings.group);
	const trees = createTrees(frame, camera, renderer, lit, ortho);
	scene.add(trees.tiles.group, trees.group);

	// Lago: nel riflesso solo gli edifici e gli alberi vicini alla camera
	const lake = createLake(frame, atmosphere.sun, true, renderer.capabilities.getMaxAnisotropy(), (render) =>
		withNearbyBuildingsOnly(buildings, camera.position, 600, () => trees.withNearbyOnly(camera.position, 500, render)),
	);
	scene.add(lake.mesh);

	// Resa finale in HDR: alone leggero sui riflessi del sole, poi tone mapping.
	// Senza buffer a virgola mobile (alcuni smartphone) si resta a 8 bit: niente alone sui riflessi.
	const hdr = renderer.extensions.has('EXT_color_buffer_half_float') || renderer.extensions.has('EXT_color_buffer_float');
	const composer = new EffectComposer(
		renderer,
		new WebGLRenderTarget(innerWidth, innerHeight, { type: hdr ? HalfFloatType : UnsignedByteType, samples: 4 }),
	);
	composer.addPass(new RenderPass(scene, camera));
	composer.addPass(new UnrealBloomPass(new Vector2(innerWidth, innerHeight), 0.1, 0.4, 1.4));
	composer.addPass(new OutputPass());
	composer.setSize(innerWidth, innerHeight);

	const collider = new BuildingCollider(buildings);
	const controls = new NavigatorControls(camera, renderer.domElement, frame);
	controls.collider = collider;
	const minimap = new Minimap(frame, camera, controls, (e, n) => {
		// stessa altezza dal suolo e stessa direzione di vista
		const agl = camera.position.y - frame.groundY(camera.position.x, camera.position.z);
		const up = controls.mode === 'cammina' ? 1.7 : Math.max(agl, 60);
		controls.teleport(e, n, up, MathUtils.radToDeg(controls.yaw), MathUtils.radToDeg(controls.pitch));
		flash(`E ${Math.round(e).toLocaleString('de-CH')} · N ${Math.round(n).toLocaleString('de-CH')}`);
	});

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
		// pulsanti per il touch: si ricostruiscono solo al cambio di stato, non a ogni frame
		if (tour.state !== tourState) {
			tourState = tour.state;
			tourActions.innerHTML =
				tour.state === 'drawing'
					? '<button data-key="Backspace">↶ Togli</button><button data-key="Delete">Svuota</button>' +
						'<button data-key="KeyT">Piedi / drone</button><button data-key="Enter">▶ Parti</button><button data-key="Escape">✕</button>'
					: '<button data-key="Space">⏯ Pausa</button><button data-key="KeyP">✕ Esci</button>';
		}
		const km = (tour.lengthMeters / 1000).toFixed(2);
		if (tour.state === 'drawing') {
			tourInfo.innerHTML =
				`<b>✏️ Disegna il percorso</b> ${tour.pointCount} punti · ${km} km · ${tour.styleLabel}` +
				(touchUi()
					? '<small>tocca per aggiungere un punto · trascina per spostare · pizzica per lo zoom</small>'
					: '<small>clic aggiungi · Backspace togli · Canc svuota · T piedi/drone · WASD sposta · rotella zoom · Invio parti · Esc/P esci</small>');
		} else {
			const pct = Math.round(tour.progress * 100);
			tourInfo.innerHTML =
				`<b>${tour.state === 'paused' ? '⏸' : '▶'} ${tour.styleLabel}</b> ${pct}% di ${km} km · ${Math.round(tour.speedKmh)} km/h` +
				`<div class="bar"><i style="width:${pct}%"></i></div>` +
				(touchUi()
					? '<small>pizzica per la velocità · trascina per guardarti intorno · joystick per il controllo libero</small>'
					: '<small>Spazio pausa · rotella velocità · trascina per guardarti intorno · WASD/Esc controllo libero · P esci</small>');
		}
	});
	scene.add(tour.group);

	const go = (code: string) => {
		const p = PLACES[code];
		controls.teleport(p.e, p.n, p.up, p.yaw, p.pitch);
		flash(p.name);
	};
	go('Digit2');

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
		{ label: '✏️ Disegna un percorso', action: () => pressKey('KeyP') },
		{ label: '🏢 Edifici sì / no', action: () => pressKey('KeyB') },
		{ label: '❔ Aiuto', action: () => pressKey('KeyH') },
	]);
	touch.whenEnabled(() => {
		$('help').classList.add('hidden');
		minimap.resize();
	});

	window.addEventListener('keydown', (e) => {
		if (tour.active) return; // durante il percorso valgono solo i suoi tasti
		if (PLACES[e.code]) go(e.code);
		if (e.code === 'KeyB') {
			buildings.group.visible = !buildings.group.visible;
			flash(buildings.group.visible ? 'Edifici visibili' : 'Edifici nascosti');
		}
		if (e.code === 'KeyN') {
			collider.enabled = !collider.enabled;
			flash(collider.enabled ? 'Collisione edifici attiva' : 'Attraversa edifici');
		}
		if (e.code === 'KeyH') $('help').classList.toggle('hidden');
		if (e.code === 'KeyG') flash(controls.mode === 'volo' ? 'Modalità volo' : 'Modalità cammina');
	});
	document.addEventListener('pointerlockchange', () => {
		document.body.classList.toggle('locked', controls.locked);
	});

	window.addEventListener('resize', () => {
		camera.aspect = innerWidth / innerHeight;
		camera.updateProjectionMatrix();
		renderer.setSize(innerWidth, innerHeight);
		composer.setSize(innerWidth, innerHeight);
		atmosphere.resize();
		buildings.setResolutionFromRenderer(camera, renderer);
		trees.resize();
	});

	if (import.meta.env.DEV) Object.assign(window, { app: { scene, camera, renderer, terrain, buildings, buildingLod, frame, controls, collider, tour, atmosphere, ortho, trees, lake, composer } });
	loading.classList.add('done');

	const clock = new Clock();
	const view = new Vector3();
	let statusTimer = 0;
	const frameLoop = () => {
		const dt = clock.getDelta();
		controls.analog.forward = touch.move.y;
		controls.analog.right = touch.move.x;
		controls.analog.up = touch.vertical;
		if (tour.active) tour.update(dt);
		else controls.update(dt);
		lake.update(dt);
		terrain.update(camera, innerHeight);
		atmosphere.update(dt);
		buildings.update();
		buildingLod.update(camera.position);
		trees.update();
		const here = frame.toLV95(camera.position.x, camera.position.z);
		camera.getWorldDirection(view);
		ortho.update(dt, here.e, here.n, view.x, -view.z, camera.position.y - frame.groundY(camera.position.x, camera.position.z));
		composer.render(dt);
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
