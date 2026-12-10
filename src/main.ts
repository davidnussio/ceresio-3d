import {
	ACESFilmicToneMapping,
	Clock,
	Color,
	DirectionalLight,
	Fog,
	HemisphereLight,
	MathUtils,
	PerspectiveCamera,
	Scene,
	Vector3,
	WebGLRenderer,
} from 'three';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { createBuildings, withNearbyBuildingsOnly } from './buildings';
import { BuildingCollider } from './collision';
import { NavigatorControls } from './controls';
import { GeoFrame, type Meta } from './geo';
import { Minimap } from './minimap';
import { PathTour } from './path';
import { buildTerrain } from './terrain';
import { createLake } from './water';
import './style.css';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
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

	const renderer = new WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
	renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
	renderer.setSize(innerWidth, innerHeight);
	renderer.toneMapping = ACESFilmicToneMapping;
	renderer.toneMappingExposure = 0.55;
	$('app').appendChild(renderer.domElement);

	const scene = new Scene();
	const haze = new Color(0xc8d6e2);
	scene.fog = new Fog(haze, 2500, 14000);
	scene.background = haze;

	const camera = new PerspectiveCamera(65, innerWidth / innerHeight, 0.1, 60000);

	// Cielo e sole
	const sky = new Sky();
	sky.scale.setScalar(50000);
	const sun = new Vector3().setFromSphericalCoords(1, MathUtils.degToRad(90 - 35), MathUtils.degToRad(200));
	const u = sky.material.uniforms;
	u.sunPosition.value.copy(sun);
	u.turbidity.value = 6;
	u.rayleigh.value = 1.4;
	u.mieCoefficient.value = 0.004;
	u.mieDirectionalG.value = 0.8;
	scene.add(sky);

	scene.add(new HemisphereLight(0xdfe9f5, 0x5d5a48, 1.6));
	const sunLight = new DirectionalLight(0xfff1dc, 2.6);
	sunLight.position.copy(sun).multiplyScalar(5000);
	scene.add(sunLight);

	// Terreno, con livelli di dettaglio
	const t0 = performance.now();
	const terrain = buildTerrain(frame, renderer);
	scene.add(terrain.group);
	console.info(`terreno costruito in ${Math.round(performance.now() - t0)} ms`);

	// Edifici
	const { tiles: buildings, lod: buildingLod } = createBuildings(frame, camera, renderer);
	scene.add(buildings.group);

	// Lago: nel riflesso solo gli edifici entro 600 m dalla camera
	const lake = createLake(frame, sun, true, renderer.capabilities.getMaxAnisotropy(), (render) =>
		withNearbyBuildingsOnly(buildings, camera.position, 600, render),
	);
	scene.add(lake.mesh);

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
	const tour = new PathTour(camera, renderer.domElement, frame, controls, collider, flash, () => {
		tourPanel.classList.toggle('show', tour.active);
		if (!tour.active) return;
		const km = (tour.lengthMeters / 1000).toFixed(2);
		if (tour.state === 'drawing') {
			tourPanel.innerHTML =
				`<b>✏️ Disegna il percorso</b> ${tour.pointCount} punti · ${km} km · ${tour.styleLabel}` +
				'<small>clic aggiungi · Backspace togli · Canc svuota · T piedi/drone · WASD sposta · rotella zoom · Invio parti · Esc/P esci</small>';
		} else {
			const pct = Math.round(tour.progress * 100);
			tourPanel.innerHTML =
				`<b>${tour.state === 'paused' ? '⏸' : '▶'} ${tour.styleLabel}</b> ${pct}% di ${km} km · ${Math.round(tour.speedKmh)} km/h` +
				`<div class="bar"><i style="width:${pct}%"></i></div>` +
				'<small>Spazio pausa · rotella velocità · trascina per guardarti intorno · WASD/Esc controllo libero · P esci</small>';
		}
	});
	scene.add(tour.group);

	const go = (code: string) => {
		const p = PLACES[code];
		controls.teleport(p.e, p.n, p.up, p.yaw, p.pitch);
		flash(p.name);
	};
	go('Digit2');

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
		buildings.setResolutionFromRenderer(camera, renderer);
	});

	if (import.meta.env.DEV) Object.assign(window, { app: { scene, camera, renderer, terrain, buildings, buildingLod, frame, controls, collider, tour } });
	loading.classList.add('done');

	const clock = new Clock();
	let statusTimer = 0;
	renderer.setAnimationLoop(() => {
		const dt = clock.getDelta();
		if (tour.active) tour.update(dt);
		else controls.update(dt);
		lake.update(dt);
		terrain.update(camera, innerHeight);
		camera.updateMatrixWorld();
		buildings.update();
		buildingLod.update(camera.position);
		renderer.render(scene, camera);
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
	});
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
