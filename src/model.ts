import {
	type AnimationAction,
	type AnimationClip,
	AnimationMixer,
	Box3,
	ConeGeometry,
	CylinderGeometry,
	Group,
	type Material,
	MathUtils,
	Matrix4,
	Mesh,
	MeshBasicMaterial,
	type Object3D,
	type PerspectiveCamera,
	RingGeometry,
	SkinnedMesh,
	Sphere,
	type Texture,
	Vector3,
} from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Lit } from './atmosphere';
import type { BuildingCollider } from './collision';
import type { GeoFrame } from './geo';

const FADE = 0.3; // secondi di dissolvenza tra due animazioni
const MARK_TIME = 3; // secondi in cui il segno resta dopo aver posato il modello
const CLEAR = 0.2; // metri tra il modello e il muro davanti a cui viene posato
const NO_MODEL = 'Nessun modello: trascina un file .glb sulla pagina o premi O';
const OUTSIDE = "Qui il modello finirebbe fuori dall'area";
const isModelFile = (name: string) => /\.(glb|gltf)$/i.test(name);

/** Raggio lungo cui cercare il punto d'appoggio: dalla camera, attraverso il centro dello schermo o il puntatore. */
interface Aim {
	origin: Vector3;
	dir: Vector3;
	reach: number;
}

type Spot = 'terreno' | 'tetto' | 'muro';
const SPOT: Record<Spot, string> = { terreno: 'sul terreno', tetto: 'su un tetto', muro: 'ai piedi del muro' };

/**
 * Modello glTF scelto da chi guarda: un file .glb trascinato sulla pagina o preso dal selettore di file.
 * Il file viene letto in memoria dal browser e non entra nei dati del progetto; al ricaricamento va scelto di nuovo.
 * Resta com'è (unità in metri, nessuna scala): viene solo appoggiato sulla prima cosa che si vede nel punto
 * indicato (il centro dello schermo, o il punto in cui si lascia il file) e rivolto verso la camera.
 * Un anello a terra e una freccia sopra segnano il punto. Se contiene animazioni parte la prima.
 */
export class UserModel {
	/** Da mettere in scena: contiene il modello e il segno del punto. */
	readonly group = new Group();

	/** Posizione e rotazione stanno qui; il contenuto del file sta sotto, senza modifiche. */
	private body = new Group();
	private root: Object3D | null = null;
	private mixer: AnimationMixer | null = null;
	private clips: AnimationClip[] = [];
	private meshes: Mesh[] = [];
	private bounds: (() => void)[] = [];
	private action: AnimationAction | null = null;
	private clipIndex = 0;
	private height = 0;
	private lift = 0; // quanto alzare l'origine perché il punto più basso tocchi il suolo
	private radius = 0; // ingombro in pianta attorno all'origine
	private loads = 0;
	private input = document.createElement('input');

	// segno del punto: sempre sopra a terreno ed edifici, come la linea del percorso
	private marker = new Group();
	private markMaterial = new MeshBasicMaterial({ color: 0xffb020, transparent: true, depthTest: false, depthWrite: false, fog: false });
	private ring = new Mesh(new RingGeometry(0.72, 1, 48).rotateX(-Math.PI / 2), this.markMaterial);
	private arrow = new Mesh(new ConeGeometry(0.5, 1, 12).rotateX(Math.PI).translate(0, 0.5, 0), this.markMaterial);
	private shaft = new Mesh(new CylinderGeometry(1, 1, 1, 6).translate(0, 0.5, 0), this.markMaterial);
	private markTime = 0; // secondi di segno rimasti
	private markTop = 0; // quota sopra il punto da cui parte la freccia: l'altezza del modello, 0 se non c'è ancora
	private markRadius = 0;
	private previewing = false; // un file è sopra la pagina: il segno segue il puntatore
	private aiming = false; // J premuto: il modello segue lo sguardo
	private aimText = '';

	private aimRay: Aim = { origin: new Vector3(), dir: new Vector3(), reach: 0 };
	private point = new Vector3();
	private probe = new Vector3();
	private normal = new Vector3();
	private flat = new Vector3();

	constructor(
		private camera: PerspectiveCamera,
		private frame: GeoFrame,
		private collider: BuildingCollider,
		private lit: Lit,
		private onMessage: (text: string) => void,
		private invalidate: () => void,
	) {
		for (const part of [this.ring, this.arrow, this.shaft]) {
			part.renderOrder = 999;
			part.frustumCulled = false;
			this.marker.add(part);
		}
		this.marker.visible = false;
		this.group.add(this.body, this.marker);

		this.input.type = 'file';
		this.input.accept = '.glb,.gltf,model/gltf-binary';
		this.input.addEventListener('change', () => {
			const file = this.input.files?.[0];
			this.input.value = ''; // lo stesso file si può scegliere di nuovo
			if (file) void this.load(file);
		});

		const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files') ?? false;
		window.addEventListener('dragenter', (e) => {
			if (hasFiles(e) && !e.relatedTarget) this.onMessage('Lascia il file .glb nel punto in cui lo vuoi');
		});
		window.addEventListener('dragover', (e) => {
			if (!hasFiles(e)) return;
			e.preventDefault(); // senza, il browser aprirebbe il file al posto della pagina
			e.dataTransfer!.dropEffect = 'copy';
			// il segno mostra dove finirà il modello se il file viene lasciato qui
			this.previewing = this.locate(this.aim(e.clientX, e.clientY), CLEAR) !== null;
			if (this.previewing) this.mark(0, 0);
			else this.marker.visible = false;
		});
		window.addEventListener('dragleave', (e) => {
			if (e.relatedTarget) return; // si è solo passati da un elemento all'altro della pagina
			this.previewing = false;
			this.marker.visible = false;
		});
		window.addEventListener('drop', (e) => {
			if (!hasFiles(e)) return;
			e.preventDefault();
			this.previewing = false;
			const file = [...e.dataTransfer!.files].find((f) => isModelFile(f.name));
			if (file) {
				// il raggio va copiato: mentre il file si carica la camera può muoversi
				const { origin, dir, reach } = this.aim(e.clientX, e.clientY);
				void this.load(file, { origin: origin.clone(), dir: dir.clone(), reach });
			} else {
				this.marker.visible = false;
				this.onMessage('Serve un file .glb');
			}
		});
	}

	/** Le mesh che possono cambiare forma anche a camera ferma. */
	get animatedMeshes() {
		return this.mixer ? this.meshes : null;
	}

	get loaded() {
		return this.root !== null;
	}

	/** Apre il selettore di file (va chiamato da un tasto o da un tocco). */
	pick() {
		document.exitPointerLock();
		this.input.click();
	}

	/**
	 * Legge il file, sostituisce il modello precedente e lo posa lungo `at`:
	 * il punto in cui il file è stato lasciato, o il centro dello schermo se è stato scelto dal selettore.
	 */
	async load(file: File, at?: Aim) {
		const id = ++this.loads;
		this.onMessage(`Carico ${file.name}…`);
		try {
			const gltf = await parse(await file.arrayBuffer());
			if (id !== this.loads) return dispose(gltf.scene); // nel frattempo ne è arrivato un altro
			this.clear();
			const root = gltf.scene;
			const materials = new Set<Material>();
			root.traverse((o) => {
				const mesh = o as Mesh;
				if (!mesh.material) return;
				for (const m of [mesh.material].flat()) materials.add(m);
				if (!mesh.isMesh) return;
				mesh.castShadow = mesh.receiveShadow = true;
				this.meshes.push(mesh);
				if (mesh instanceof SkinnedMesh) {
					// Con morph target anche la geometria di partenza cambia.
					if (mesh.geometry.morphAttributes.position) mesh.frustumCulled = false;
					else this.bounds.push(skinBounds(mesh));
				}
			});
			// stessa luce, ombre a cascata e foschia di terreno ed edifici
			for (const m of materials) this.lit(m, 'modello');

			// ingombro nella posa di riposo, prima di spostarlo
			root.updateMatrixWorld(true);
			const box = new Box3().setFromObject(root);
			const sane = !box.isEmpty() && [...box.min.toArray(), ...box.max.toArray()].every(Number.isFinite);
			this.height = sane ? box.max.y - box.min.y : 0;
			this.lift = sane ? -box.min.y : 0;
			this.radius = sane ? Math.max(-box.min.x, box.max.x, -box.min.z, box.max.z, 0) : 0;

			this.root = root;
			this.body.add(root);
			this.invalidate();
			this.clips = gltf.animations;
			if (this.clips.length) {
				this.mixer = new AnimationMixer(root);
				this.play(0);
			}
			const where = this.put(at ?? this.aim());
			const name = file.name.replace(/\.[^.]+$/, '');
			const clips = this.clips.length === 1 ? '1 animazione' : `${this.clips.length} animazioni`;
			const text = `🧍 ${name} · alto ${meters(this.height)} · ${this.clips.length ? clips : 'senza animazioni'}`;
			console.info(where ? `${text} · ${where}` : text);
			this.onMessage(where ? text : OUTSIDE);
		} catch (err) {
			console.error(err);
			if (id !== this.loads) return;
			this.marker.visible = false;
			this.onMessage(`Non riesco a leggere ${file.name}: serve un .glb completo`);
		}
	}

	/**
	 * Tenendo premuto (`on`) il modello segue il centro dello schermo, con il segno a terra; al rilascio resta lì.
	 * Un tocco breve lo porta subito nel punto guardato.
	 */
	follow(on: boolean) {
		if (on === this.aiming) return;
		if (on && !this.root) return this.onMessage(NO_MODEL);
		this.aiming = on;
		document.body.classList.toggle('aiming', on); // mostra il mirino anche senza mouse catturato
		if (on) return this.track();
		const where = this.put(this.aim());
		this.onMessage(where ? `Modello ${where}` : OUTSIDE);
	}

	/** Passa all'animazione successiva del file. */
	nextClip() {
		if (!this.root) return this.onMessage(NO_MODEL);
		if (this.clips.length < 2) {
			return this.onMessage(this.clips.length ? 'Il modello ha una sola animazione' : 'Il modello non ha animazioni');
		}
		this.play((this.clipIndex + 1) % this.clips.length);
		const name = this.clips[this.clipIndex].name || 'senza nome';
		this.onMessage(`Animazione ${this.clipIndex + 1} di ${this.clips.length}: ${name}`);
	}

	/** Da chiamare a ogni frame. */
	update(dt: number) {
		this.mixer?.update(dt);
		if (this.aiming) this.track();
		if (this.mixer || this.bounds.length) {
			this.body.updateMatrixWorld();
			for (const update of this.bounds) update();
		}
		if (!this.marker.visible) return;
		const held = this.aiming || this.previewing;
		if (!held && (this.markTime -= dt) <= 0) {
			this.marker.visible = false;
			return;
		}
		this.markMaterial.opacity = 0.95 * (held ? 1 : Math.min(1, this.markTime / 0.5));
		// misure in pixel dello schermo: il segno si legge anche quando il modello è lontano e piccolo
		const distance = this.marker.position.distanceTo(this.camera.position);
		const px = (2 * distance * Math.tan(MathUtils.degToRad(this.camera.fov / 2))) / innerHeight;
		this.ring.scale.setScalar(Math.max(this.markRadius * 1.5, 0.3, 26 * px));
		const top = this.markTop + 8 * px;
		this.arrow.position.y = top;
		this.arrow.scale.set(14 * px, 18 * px, 14 * px);
		this.shaft.position.y = top + 16 * px;
		this.shaft.scale.set(1.5 * px, 44 * px, 1.5 * px);
	}

	/** Il modello segue lo sguardo; il messaggio cambia solo quando cambia quello che dice. */
	private track() {
		const where = this.put(this.aim());
		const text = where ? `Modello ${where} · rilascia J per lasciarlo qui` : OUTSIDE;
		if (text !== this.aimText) this.onMessage(text);
		this.aimText = text;
	}

	/** Raggio dalla camera attraverso un punto dello schermo (in pixel); senza coordinate, il centro. */
	private aim(clientX = innerWidth / 2, clientY = innerHeight / 2): Aim {
		const { origin, dir } = this.aimRay;
		this.camera.updateMatrixWorld();
		origin.copy(this.camera.position);
		dir.set((clientX / innerWidth) * 2 - 1, 1 - (clientY / innerHeight) * 2, 0.5).unproject(this.camera).sub(origin).normalize();
		// fin dove può arrivare: una trentina di metri a piedi, di più dall'alto o con un modello grande
		const agl = Math.max(origin.y - this.frame.groundY(origin.x, origin.z), 0);
		this.aimRay.reach = Math.max(30, this.height * 6) + agl * 3;
		return this.aimRay;
	}

	/**
	 * Posa il modello nel punto trovato lungo il raggio, lo gira verso la camera e accende il segno.
	 * Restituisce dove è finito («a 12 m, sul terreno»), o null se il punto è fuori dall'area: allora resta dov'era.
	 */
	private put(aim: Aim): string | null {
		const spot = this.locate(aim, this.radius + CLEAR);
		if (!spot) {
			this.marker.visible = false;
			return null;
		}
		const p = this.point;
		const cam = this.camera.position;
		this.invalidate();
		this.body.position.set(p.x, p.y + this.lift, p.z);
		// il davanti di un modello glTF è +Z
		this.body.rotation.y = Math.atan2(cam.x - p.x, cam.z - p.z);
		this.mark(this.height, this.radius);
		const distance = p.distanceTo(cam);
		return `a ${distance < 10 ? distance.toFixed(1) : Math.round(distance)} m, ${SPOT[spot]}`;
	}

	/** Accende il segno su `point`; resta finché si mira o si trascina, poi ancora qualche secondo. */
	private mark(top: number, radius: number) {
		this.marker.position.copy(this.point);
		this.marker.visible = true;
		this.markTop = top;
		this.markRadius = radius;
		this.markTime = MARK_TIME;
	}

	/**
	 * Cerca lungo il raggio il punto d'appoggio e lo scrive in `point`: la prima cosa che si vede, non quello
	 * che ci sta dietro o sopra. Sul terreno o su un tetto visto dall'alto il modello va proprio lì; davanti a un
	 * muro va ai suoi piedi, staccato di `margin`; se lo sguardo non incontra nulla va sotto la fine del raggio.
	 * Restituisce su cosa poggia, o null se il punto è fuori dall'area.
	 */
	private locate({ origin, reach, ...aim }: Aim, margin: number): Spot | null {
		let dir = aim.dir;
		let ground = this.groundAlong(origin, dir, reach);
		let wall = this.collider.raycast(origin, dir, ground ?? reach, this.normal);
		if (ground === null && wall === null && dir.y > 0) {
			// si guarda il cielo: si riparte in orizzontale, così il punto non finisce più in alto degli occhi
			dir = this.flat.set(dir.x, 0, dir.z).normalize();
			ground = this.groundAlong(origin, dir, reach);
			wall = this.collider.raycast(origin, dir, ground ?? reach, this.normal);
		}
		const p = this.point.copy(origin).addScaledVector(dir, wall ?? ground ?? reach);
		const n = this.normal;
		const roofSeen = wall !== null && n.y > 0.6; // falda o terrazza vista da sopra
		let spot: Spot = 'terreno';
		let top = p.y; // quota sotto cui cercare un piano su cui poggiare
		if (wall !== null && !roofSeen) {
			const across = Math.hypot(n.x, n.z);
			const back = Math.min(margin, wall / 2);
			if (across > 0.1) p.set(p.x + (n.x / across) * back, p.y, p.z + (n.z / across) * back);
			top = Math.min(p.y, origin.y); // non su un balcone più in alto degli occhi
			spot = 'muro';
		}
		const { e, n: north } = this.frame.toLV95(p.x, p.z);
		if (!this.frame.contains(e, north)) return null;
		const floor = this.frame.groundY(p.x, p.z);
		if (roofSeen) {
			p.y = Math.max(p.y, floor);
			return 'tetto';
		}
		p.y = floor;
		if (wall === null && ground !== null) return spot; // lo sguardo tocca il terreno
		// il punto è in aria (davanti a un muro, o alla fine del raggio): sotto può esserci un tetto più basso
		const roof = top > floor ? this.collider.surfaceBelow(this.probe.set(p.x, top, p.z), top - floor + 1, true) : null;
		if (roof === null || roof < floor + 0.05) return spot;
		p.y = roof;
		return 'tetto';
	}

	/** Distanza a cui il raggio entra nel terreno, entro `reach`; null se non lo tocca. */
	private groundAlong(origin: Vector3, dir: Vector3, reach: number): number | null {
		const p = this.probe;
		const under = (t: number) => {
			p.copy(origin).addScaledVector(dir, t);
			return p.y <= this.frame.groundY(p.x, p.z);
		};
		const step = Math.max(0.25, reach / 400);
		for (let t = 0; t <= reach; t += step) {
			if (!under(t)) continue;
			// tra l'ultimo passo fuori e il primo dentro, per bisezione
			let out = Math.max(t - step, 0);
			let inside = t;
			for (let i = 0; i < 8; i++) {
				const mid = (out + inside) / 2;
				if (under(mid)) inside = mid;
				else out = mid;
			}
			return inside;
		}
		return null;
	}

	private play(index: number) {
		const next = this.mixer!.clipAction(this.clips[index]);
		next.reset().play();
		if (this.action && this.action !== next) this.action.crossFadeTo(next, FADE, false);
		this.action = next;
		this.clipIndex = index;
	}

	private clear() {
		this.meshes = [];
		this.bounds = [];
		if (!this.root) return;
		this.mixer?.stopAllAction();
		this.mixer?.uncacheRoot(this.root);
		this.body.remove(this.root);
		dispose(this.root);
		this.root = this.mixer = this.action = null;
		this.clips = [];
	}
}

/**
 * Un box per osso, calcolato una volta sui vertici che influenza. L'unione
 * dei box trasformati contiene anche i vertici interpolati fra più ossa.
 * Per scartare la mesh fuori vista, anche nei passaggi delle ombre, a ogni
 * frame bastano gli otto angoli per osso anziché tutti i vertici.
 */
function skinBounds(mesh: SkinnedMesh) {
	const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
	const { bones, boneInverses } = mesh.skeleton;
	const boxes = bones.map(() => new Box3());
	const p = new Vector3();
	for (let i = 0; i < position.count; i++) {
		p.fromBufferAttribute(position, i).applyMatrix4(mesh.bindMatrix);
		for (let k = 0; k < 4; k++) {
			if (skinWeight.getComponent(i, k) > 0) boxes[skinIndex.getComponent(i, k)].expandByPoint(p);
		}
	}
	const matrix = new Matrix4();
	const tmp = new Box3();
	const box = new Box3();
	const sphere = (mesh.boundingSphere = new Sphere());
	return () => {
		box.makeEmpty();
		for (let j = 0; j < bones.length; j++) {
			if (boxes[j].isEmpty()) continue;
			matrix.multiplyMatrices(mesh.bindMatrixInverse, bones[j].matrixWorld).multiply(boneInverses[j]);
			box.union(tmp.copy(boxes[j]).applyMatrix4(matrix));
		}
		box.getBoundingSphere(sphere);
	};
}

/**
 * Decodifica un glTF binario. GLTFLoader è già nella pagina per gli edifici;
 * il decoder meshopt arriva solo al primo modello, non all'avvio.
 */
async function parse(buffer: ArrayBuffer) {
	const { MeshoptDecoder } = await import('three/examples/jsm/libs/meshopt_decoder.module.js');
	const draco = new DRACOLoader().setDecoderPath('draco/');
	try {
		return await new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder).parseAsync(buffer, '');
	} finally {
		draco.dispose();
	}
}

/** Libera geometrie, materiali e texture di un modello tolto dalla scena. */
function dispose(root: Object3D) {
	root.traverse((o) => {
		const mesh = o as Mesh;
		mesh.geometry?.dispose();
		if (mesh instanceof SkinnedMesh) mesh.skeleton.dispose();
		if (!mesh.material) return;
		for (const m of [mesh.material].flat()) {
			for (const value of Object.values(m)) {
				const texture = value as Texture | null;
				if (!texture?.isTexture) continue;
				texture.dispose();
				(texture.source.data as ImageBitmap | null)?.close?.();
			}
			m.dispose();
		}
	});
}

const meters = (m: number) => (m < 1 ? `${Math.round(m * 100)} cm` : `${m.toFixed(m < 10 ? 2 : 0)} m`);
