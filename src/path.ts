import {
	BufferGeometry,
	CatmullRomCurve3,
	Float32BufferAttribute,
	Group,
	MathUtils,
	type PerspectiveCamera,
	Points,
	PointsMaterial,
	Raycaster,
	Vector2,
	Vector3,
} from 'three';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { BuildingCollider } from './collision';
import { type NavigatorControls, wheelSteps } from './controls';
import type { GeoFrame } from './geo';

export type TourStyle = 'piedi' | 'drone' | 'aereo';
type State = 'off' | 'drawing' | 'running' | 'paused';

/** Modalità di percorrenza: velocità di base (m/s), quota sopra suolo o tetti (m), distanza dello sguardo (m). */
export const STYLES: Record<TourStyle, { speed: number; height: number; lookAhead: number; label: string }> = {
	piedi: { speed: 5 / 3.6, height: 1.7, lookAhead: 10, label: '🚶 a piedi' },
	drone: { speed: 60 / 3.6, height: 80, lookAhead: 70, label: '🛸 drone' },
	aereo: { speed: 180 / 3.6, height: 300, lookAhead: 260, label: '✈︎ volo alto' },
};
const STYLE_KEYS: Record<string, TourStyle> = { Digit1: 'piedi', Digit2: 'drone', Digit3: 'aereo' };
const SPEED_STEP = 1.25;

/**
 * Percorso disegnato a clic dall'alto e percorso dalla camera.
 *   P = entra/esci dalla modalità disegno · clic = aggiungi punto · Backspace = togli l'ultimo
 *   1 / 2 / 3 (o T) = a piedi / drone / volo alto · − / + = velocità · Invio = parti
 *   Spazio = pausa · rotella = velocità · WASD = interrompi
 */
export class PathTour {
	state: State = 'off';
	style: TourStyle = 'piedi';
	speedFactor = 1;

	private points: { e: number; n: number }[] = [];
	/** Punti arrivati da un link: non sostituiscono il percorso salvato finché non li si modifica. */
	private linked = false;
	private curve: CatmullRomCurve3 | null = null;
	private length = 0;
	private s = 0; // metri percorsi
	private lookYaw = 0; // scostamento dello sguardo dato dal mouse
	private lookPitch = 0;
	private dragging = false;
	private lastLook = 0;
	private saved: { pos: Vector3; yaw: number; pitch: number } | null = null;
	private transition: { from: Vector3; to: Vector3; fromPitch: number; toPitch: number; t: number } | null = null;
	private overview = new Vector3();

	readonly group = new Group();
	private line: Line2;
	private lineMaterial: LineMaterial;
	private markers: Points;
	private tmp = new Vector3();
	private tmp2 = new Vector3();

	constructor(
		private camera: PerspectiveCamera,
		private dom: HTMLElement,
		private frame: GeoFrame,
		private controls: NavigatorControls,
		private collider: BuildingCollider,
		private onMessage: (text: string) => void,
		private onChange: () => void,
		/** Chiave del percorso salvato nel browser: uno per città. */
		private storageKey: string,
	) {
		// sempre sopra a terreno ed edifici, per vederlo anche dietro i palazzi
		// linea spessa in pixel (le linee WebGL normali sono larghe 1 px)
		this.lineMaterial = new LineMaterial({
			color: 0xffb020,
			linewidth: 5,
			depthTest: false,
			transparent: true,
			opacity: 0.95,
			fog: false,
		});
		this.line = new Line2(new LineGeometry(), this.lineMaterial);
		this.line.visible = false;
		this.markers = new Points(
			new BufferGeometry(),
			new PointsMaterial({ color: 0xffffff, size: 11, sizeAttenuation: false, depthTest: false, fog: false }),
		);
		this.line.renderOrder = this.markers.renderOrder = 999;
		this.line.frustumCulled = this.markers.frustumCulled = false;
		this.group.add(this.line, this.markers);
		this.group.visible = false;

		const { area } = frame.meta;
		const c = frame.toLocal((area.e0 + area.e1) / 2, (area.n0 + area.n1) / 2, 0, new Vector3());
		// altezza a cui l'intera area entra nell'inquadratura verticale
		const half = Math.max(area.e1 - area.e0, area.n1 - area.n0) / 2;
		const h = (half * 1.05) / Math.tan(MathUtils.degToRad(camera.fov / 2));
		this.overview.set(c.x, c.y + 300 + h, c.z);

		try {
			const stored = JSON.parse(localStorage.getItem(this.storageKey) ?? 'null');
			if (Array.isArray(stored?.points)) this.points = stored.points;
			if (stored?.style in STYLES) this.style = stored.style;
			if (Number.isFinite(stored?.speedFactor)) this.speedFactor = MathUtils.clamp(stored.speedFactor, 0.25, 40);
		} catch {
			/* percorso salvato illeggibile: si riparte da vuoto */
		}
		this.rebuild();

		window.addEventListener('keydown', (e) => this.onKey(e));
		dom.addEventListener('click', (e) => this.onClick(e));
		// mouse (il touch passa da look, zoom e pan, chiamati dai controlli touch)
		dom.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'touch') return;
			if (this.state === 'running' || this.state === 'paused') this.dragging = e.button === 0;
		});
		window.addEventListener('pointerup', () => (this.dragging = false));
		window.addEventListener('pointermove', (e) => {
			if (this.dragging && e.pointerType !== 'touch') this.look(e.movementX, e.movementY);
		});
		dom.addEventListener(
			'wheel',
			(e) => {
				if (this.state === 'drawing') this.zoom(1.15 ** -wheelSteps(e));
				else this.scaleSpeed(1.25 ** wheelSteps(e));
			},
			{ passive: true },
		);
	}

	get active() {
		return this.state !== 'off';
	}

	/** Percorso dato dall'esterno (i punti scritti nell'indirizzo): il primo è la partenza, l'ultimo l'arrivo. */
	setRoute(points: { e: number; n: number }[]) {
		this.points = points.map(({ e, n }) => ({ e, n }));
		this.linked = true;
		this.rebuild();
	}

	get pointCount() {
		return this.points.length;
	}

	get lengthMeters() {
		return this.length;
	}

	get progress() {
		return this.length ? this.s / this.length : 0;
	}

	get speedKmh() {
		return STYLES[this.style].speed * this.speedFactor * 3.6;
	}

	get styleLabel() {
		return STYLES[this.style].label;
	}

	/** Durante la corsa: sguardo spostato di (dx, dy) pixel; rientra da solo poco dopo. */
	look(dx: number, dy: number, perPixel = 0.004) {
		if (this.state !== 'running' && this.state !== 'paused') return;
		this.lookYaw -= dx * perPixel;
		this.lookPitch = MathUtils.clamp(this.lookPitch - dy * perPixel, -1.2, 1.2);
		this.lastLook = performance.now();
	}

	/** In disegno: avvicina (factor < 1) o allontana la vista dall'alto. */
	zoom(factor: number) {
		if (this.state !== 'drawing') return;
		const cam = this.camera.position;
		const ground = this.frame.groundY(cam.x, cam.z);
		cam.y = ground + MathUtils.clamp((cam.y - ground) * factor, 150, this.overview.y - ground);
	}

	/** In disegno: trascina la mappa di (dx, dy) pixel, come con un dito sulla carta. */
	pan(dx: number, dy: number) {
		if (this.state !== 'drawing' || this.transition) return;
		const cam = this.camera.position;
		const agl = cam.y - this.frame.groundY(cam.x, cam.z);
		const perPixel = (2 * agl * Math.tan(MathUtils.degToRad(this.camera.fov / 2))) / this.dom.clientHeight;
		cam.x -= dx * perPixel;
		cam.z -= dy * perPixel;
	}

	/** In disegno o durante la corsa: moltiplica la velocità. */
	scaleSpeed(factor: number) {
		if (this.state === 'off') return;
		this.speedFactor = MathUtils.clamp(this.speedFactor * factor, 0.25, 40);
		this.save();
		this.onChange();
	}

	/** Cambia modalità (solo in disegno); la velocità torna quella tipica della modalità. */
	setStyle(style: TourStyle) {
		if (this.state !== 'drawing') return;
		this.style = style;
		this.speedFactor = 1;
		this.save();
		this.onMessage(`${STYLES[style].label} · ${Math.round(this.speedKmh)} km/h`);
		this.onChange();
	}

	// ------------------------------------------------------------ modalità

	startDrawing() {
		if (document.pointerLockElement) document.exitPointerLock();
		this.saved = { pos: this.camera.position.clone(), yaw: this.controls.yaw, pitch: this.controls.pitch };
		this.state = 'drawing';
		this.controls.enabled = false;
		this.group.visible = true;
		document.body.classList.add('drawing');
		this.flyTo(this.overview, -Math.PI / 2 + 0.001);
		this.controls.yaw = 0;
		this.onChange();
	}

	/** Esce dal disegno o dalla corsa e restituisce la camera ai controlli liberi. */
	exit(restore: boolean) {
		if (this.state === 'drawing' && restore && this.saved) {
			this.camera.position.copy(this.saved.pos);
			this.controls.yaw = this.saved.yaw;
			this.controls.pitch = this.saved.pitch;
		} else {
			// i controlli ripartono da dove guarda la camera
			this.controls.yaw = this.camera.rotation.y;
			this.controls.pitch = MathUtils.clamp(this.camera.rotation.x, -1.55, 1.55);
		}
		this.state = 'off';
		this.transition = null;
		this.controls.enabled = true;
		this.controls.velocity.set(0, 0, 0);
		this.group.visible = false;
		document.body.classList.remove('drawing');
		this.onChange();
	}

	start() {
		if (this.points.length < 2 || !this.curve) {
			this.onMessage('Servono almeno 2 punti');
			return;
		}
		this.state = 'running';
		this.transition = null;
		// la linea è disegnata sopra a tutto: vista da terra crea artefatti vicino alla camera
		this.group.visible = false;
		this.s = 0;
		this.lookYaw = this.lookPitch = 0;
		document.body.classList.remove('drawing');
		this.controls.mode = this.style === 'piedi' ? 'cammina' : 'volo';
		// posizione e sguardo iniziali senza transizione
		const p = this.pathPosition(0, this.tmp);
		this.camera.position.copy(p);
		this.camera.position.y = this.targetHeight(p.x, p.z);
		this.aim(1, true);
		this.onMessage(`Partenza ${STYLES[this.style].label}`);
		this.onChange();
	}

	// ------------------------------------------------------------ input

	private onKey(e: KeyboardEvent) {
		if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
		if (e.code === 'KeyP') {
			if (this.state === 'off') this.startDrawing();
			else this.exit(this.state === 'drawing');
			return;
		}
		if (this.state !== 'off') {
			// per carattere, non per posizione: sulla tastiera svizzera il + è Maiusc+1
			const faster = e.key === '+' || e.key === '=' || e.code === 'NumpadAdd';
			const slower = e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract';
			if (faster || slower) {
				e.preventDefault();
				this.scaleSpeed(faster ? SPEED_STEP : 1 / SPEED_STEP);
				return;
			}
		}
		if (this.state === 'drawing') {
			if (e.code === 'Backspace') {
				e.preventDefault();
				this.points.pop();
				this.linked = false;
				this.rebuild();
			} else if (e.code === 'Delete') {
				this.points = [];
				this.linked = false;
				this.rebuild();
				this.onMessage('Percorso cancellato');
			} else if (e.code === 'KeyT') {
				const order = Object.keys(STYLES) as TourStyle[];
				this.setStyle(order[(order.indexOf(this.style) + 1) % order.length]);
			} else if (STYLE_KEYS[e.code]) this.setStyle(STYLE_KEYS[e.code]);
			else if (e.code === 'Enter') this.start();
			else if (e.code === 'Escape') this.exit(true);
		} else if (this.state === 'running' || this.state === 'paused') {
			if (e.code === 'Space') {
				e.preventDefault();
				if (this.state === 'paused' && this.s >= this.length) this.s = 0; // ricomincia
				this.state = this.state === 'running' ? 'paused' : 'running';
				this.onMessage(this.state === 'paused' ? 'Pausa' : 'Riprendi');
				this.onChange();
			} else if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Escape'].includes(e.code)) {
				this.exit(false);
				this.onMessage('Percorso interrotto: controllo libero');
			}
		}
	}

	private raycaster = new Raycaster();
	private ndc = new Vector2();

	private onClick(e: MouseEvent) {
		if (this.state !== 'drawing' || this.transition) return;
		const rect = this.dom.getBoundingClientRect();
		this.ndc.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
		this.raycaster.setFromCamera(this.ndc, this.camera);
		const hit = this.pickTerrain(this.raycaster.ray.origin, this.raycaster.ray.direction);
		if (!hit) return;
		const { e: east, n: north } = this.frame.toLV95(hit.x, hit.z);
		if (!this.frame.contains(east, north)) {
			this.onMessage("Fuori dall'area del modello");
			return;
		}
		this.points.push({ e: east, n: north });
		this.linked = false;
		this.rebuild();
	}

	/** Intersezione raggio-terreno marciando sulla heightmap, poi bisezione. */
	private pickTerrain(origin: Vector3, dir: Vector3): Vector3 | null {
		const p = this.tmp.copy(origin);
		const step = Math.max(2, (origin.y - this.frame.groundY(origin.x, origin.z)) / 1500);
		let prev = 0;
		for (let t = 0; t < 40000; t += step) {
			p.copy(origin).addScaledVector(dir, t);
			if (p.y <= this.frame.groundY(p.x, p.z)) {
				let lo = prev;
				let hi = t;
				for (let i = 0; i < 20; i++) {
					const mid = (lo + hi) / 2;
					p.copy(origin).addScaledVector(dir, mid);
					if (p.y <= this.frame.groundY(p.x, p.z)) hi = mid;
					else lo = mid;
				}
				return p.copy(origin).addScaledVector(dir, hi);
			}
			prev = t;
		}
		return null;
	}

	// ------------------------------------------------------------ curva

	private save() {
		if (this.linked) return;
		localStorage.setItem(this.storageKey, JSON.stringify({ points: this.points, style: this.style, speedFactor: this.speedFactor }));
	}

	private rebuild() {
		this.save();
		const local = this.points.map(({ e, n }) => {
			const v = this.frame.toLocal(e, n, 0, new Vector3());
			v.y = 0;
			return v;
		});

		const mk: number[] = [];
		for (const v of local) mk.push(v.x, this.frame.groundY(v.x, v.z) + 4, v.z);
		this.markers.geometry.dispose();
		this.markers.geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(mk, 3));

		if (local.length < 2) {
			this.curve = null;
			this.length = 0;
			this.line.visible = false;
			if (this.active) this.onChange();
			return;
		}
		this.curve = new CatmullRomCurve3(local, false, 'centripetal');
		this.curve.arcLengthDivisions = Math.max(200, local.length * 100);
		this.length = this.curve.getLength();

		// linea appoggiata al terreno, un punto ogni ~5 m
		const n = Math.min(Math.max(Math.ceil(this.length / 5), 2), 6000);
		const pts = this.curve.getSpacedPoints(n);
		const pos: number[] = [];
		for (const v of pts) pos.push(v.x, this.frame.groundY(v.x, v.z) + 3, v.z);
		this.line.geometry.dispose();
		this.line.geometry = new LineGeometry().setPositions(pos);
		this.line.computeLineDistances();
		this.line.visible = true;
		if (this.active) this.onChange();
	}

	private pathPosition(s: number, out: Vector3) {
		const u = MathUtils.clamp(s / this.length, 0, 1);
		return this.curve!.getPointAt(u, out);
	}

	/** Quota della camera: sopra il terreno o sopra il tetto più alto sotto di lei. */
	private targetHeight(x: number, z: number) {
		const ground = this.frame.groundY(x, z);
		const from = this.tmp2.set(x, ground + 250, z);
		const roof = this.collider.surfaceBelow(from, 260);
		const base = roof !== null && roof > ground ? roof : ground;
		return base + STYLES[this.style].height;
	}

	// ------------------------------------------------------------ animazione

	private flyTo(to: Vector3, pitch: number) {
		this.transition = {
			from: this.camera.position.clone(),
			to: to.clone(),
			fromPitch: this.camera.rotation.x,
			toPitch: pitch,
			t: 0,
		};
	}

	/** Orienta la camera verso un punto più avanti sul percorso. */
	private aim(dt: number, instant = false) {
		const cfg = STYLES[this.style];
		const ahead = this.pathPosition(this.s + cfg.lookAhead, this.tmp2);
		const here = this.camera.position;
		let dx = ahead.x - here.x;
		let dz = ahead.z - here.z;
		if (dx * dx + dz * dz < 0.01) {
			// a fine percorso: mantieni la direzione dell'ultimo tratto
			const back = this.pathPosition(this.s - cfg.lookAhead, new Vector3());
			dx = here.x - back.x;
			dz = here.z - back.z;
		}
		const aheadY = this.style === 'piedi' ? this.targetHeight(ahead.x, ahead.z) : this.frame.groundY(ahead.x, ahead.z);
		const yaw = Math.atan2(-dx, -dz);
		const pitch = Math.atan2(aheadY - here.y, Math.hypot(dx, dz)) * (this.style === 'piedi' ? 0.5 : 0.6);

		// scostamento dello sguardo che rientra dolcemente quando si lascia il tasto o il dito
		if (!this.dragging && performance.now() - this.lastLook > 250) {
			const k = 1 - Math.exp(-dt * 2);
			this.lookYaw -= this.lookYaw * k;
			this.lookPitch -= this.lookPitch * k;
		}
		const rot = this.camera.rotation;
		const kk = instant ? 1 : 1 - Math.exp(-dt * 3);
		const dy = MathUtils.euclideanModulo(yaw + this.lookYaw - rot.y + Math.PI, Math.PI * 2) - Math.PI;
		rot.set(rot.x + (pitch + this.lookPitch - rot.x) * kk, rot.y + dy * kk, 0);
	}

	update(dt: number) {
		dt = Math.min(dt, 0.1);
		this.lineMaterial.resolution.set(innerWidth, innerHeight);
		const cam = this.camera;

		if (this.transition) {
			const tr = this.transition;
			tr.t = Math.min(tr.t + dt / 1.4, 1);
			const k = tr.t * tr.t * (3 - 2 * tr.t);
			cam.position.lerpVectors(tr.from, tr.to, k);
			cam.rotation.set(MathUtils.lerp(tr.fromPitch, tr.toPitch, k), cam.rotation.y * (1 - k), 0);
			if (tr.t >= 1) this.transition = null;
			return;
		}

		if (this.state === 'drawing') {
			// pan con WASD, proporzionale all'altezza
			const keys = this.controls.pressed;
			const agl = cam.position.y - this.frame.groundY(cam.position.x, cam.position.z);
			const v = agl * 0.8 * dt;
			const dx = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
			const dz = (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0) - (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0);
			cam.position.x += dx * v;
			cam.position.z += dz * v;
			cam.rotation.set(-Math.PI / 2 + 0.001, 0, 0);
			return;
		}

		if (this.state === 'running' || this.state === 'paused') {
			if (this.state === 'running') {
				this.s += STYLES[this.style].speed * this.speedFactor * dt;
				if (this.s >= this.length) {
					this.s = this.length;
					this.state = 'paused';
					this.onMessage('Arrivo! Spazio per ripartire, WASD per il controllo libero');
				}
			}
			const p = this.pathPosition(this.s, this.tmp);
			const y = this.targetHeight(p.x, p.z);
			// in salita si segue subito il suolo, in discesa con più morbidezza
			const ky = 1 - Math.exp(-dt * (y > cam.position.y ? 8 : this.style === 'piedi' ? 6 : 1.5));
			cam.position.set(p.x, cam.position.y + (y - cam.position.y) * ky, p.z);
			this.aim(dt);
			this.onChange();
		}
	}
}
