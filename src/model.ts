import {
	type AnimationAction,
	type AnimationClip,
	AnimationMixer,
	Box3,
	Group,
	type Material,
	type Mesh,
	type Object3D,
	type PerspectiveCamera,
	type Texture,
	Vector3,
} from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Lit } from './atmosphere';
import type { BuildingCollider } from './collision';
import type { GeoFrame } from './geo';

const FADE = 0.3; // secondi di dissolvenza tra due animazioni
const NO_MODEL = 'Nessun modello: trascina un file .glb sulla pagina o premi O';
const isModelFile = (name: string) => /\.(glb|gltf)$/i.test(name);

/**
 * Modello glTF scelto da chi guarda: un file .glb trascinato sulla pagina o preso dal selettore di file.
 * Il file viene letto in memoria dal browser e non entra nei dati del progetto; al ricaricamento va scelto di nuovo.
 * Resta com'è (unità in metri, nessuna scala): viene solo appoggiato al suolo nel punto guardato e rivolto
 * verso la camera. Se contiene animazioni parte la prima.
 */
export class UserModel {
	/** Posizione e rotazione stanno qui; il contenuto del file sta sotto, senza modifiche. */
	readonly group = new Group();

	private root: Object3D | null = null;
	private mixer: AnimationMixer | null = null;
	private clips: AnimationClip[] = [];
	private action: AnimationAction | null = null;
	private clipIndex = 0;
	private height = 0;
	private lift = 0; // quanto alzare l'origine perché il punto più basso tocchi il suolo
	private loads = 0;
	private input = document.createElement('input');
	private dir = new Vector3();
	private point = new Vector3();
	private above = new Vector3();

	constructor(
		private camera: PerspectiveCamera,
		private frame: GeoFrame,
		private collider: BuildingCollider,
		private lit: Lit,
		private onMessage: (text: string) => void,
	) {
		this.input.type = 'file';
		this.input.accept = '.glb,.gltf,model/gltf-binary';
		this.input.addEventListener('change', () => {
			const file = this.input.files?.[0];
			this.input.value = ''; // lo stesso file si può scegliere di nuovo
			if (file) void this.load(file);
		});

		const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files') ?? false;
		window.addEventListener('dragenter', (e) => {
			if (hasFiles(e) && !e.relatedTarget) this.onMessage('Lascia qui il file .glb');
		});
		window.addEventListener('dragover', (e) => {
			if (!hasFiles(e)) return;
			e.preventDefault(); // senza, il browser aprirebbe il file al posto della pagina
			e.dataTransfer!.dropEffect = 'copy';
		});
		window.addEventListener('drop', (e) => {
			if (!hasFiles(e)) return;
			e.preventDefault();
			const file = [...e.dataTransfer!.files].find((f) => isModelFile(f.name));
			if (file) void this.load(file);
			else this.onMessage('Serve un file .glb');
		});
	}

	get loaded() {
		return this.root !== null;
	}

	/** Apre il selettore di file (va chiamato da un tasto o da un tocco). */
	pick() {
		document.exitPointerLock();
		this.input.click();
	}

	/** Legge il file, sostituisce il modello precedente e lo posa nel punto guardato. */
	async load(file: File) {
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
				// con le ossa in movimento il volume della posa di riposo non vale più
				if ('isSkinnedMesh' in mesh) mesh.frustumCulled = false;
			});
			// stessa luce, ombre a cascata e foschia di terreno ed edifici
			for (const m of materials) this.lit(m, 'modello');

			// ingombro nella posa di riposo, prima di spostarlo
			root.updateMatrixWorld(true);
			const box = new Box3().setFromObject(root);
			const sane = !box.isEmpty() && Number.isFinite(box.min.y) && Number.isFinite(box.max.y);
			this.height = sane ? box.max.y - box.min.y : 0;
			this.lift = sane ? -box.min.y : 0;

			this.root = root;
			this.group.add(root);
			this.clips = gltf.animations;
			if (this.clips.length) {
				this.mixer = new AnimationMixer(root);
				this.play(0);
			}
			const where = this.place();
			const name = file.name.replace(/\.[^.]+$/, '');
			const clips = this.clips.length === 1 ? '1 animazione' : `${this.clips.length} animazioni`;
			const text = `🧍 ${name} · alto ${meters(this.height)} · ${this.clips.length ? clips : 'senza animazioni'}`;
			console.info(`${text}${where === null ? '' : ` · a ${meters(where)}`}`);
			if (where !== null) this.onMessage(text);
		} catch (err) {
			console.error(err);
			if (id === this.loads) this.onMessage(`Non riesco a leggere ${file.name}: serve un .glb completo`);
		}
	}

	/**
	 * Posa il modello sul suolo (o sul tetto) nel punto guardato e lo gira verso la camera.
	 * Il punto non va oltre una distanza che cresce con l'altezza dal suolo: a piedi resta a pochi passi.
	 * Restituisce la distanza dalla camera in metri, o null se non è stato posato.
	 */
	place(): number | null {
		if (!this.root) {
			this.onMessage(NO_MODEL);
			return null;
		}
		const cam = this.camera.position;
		const agl = Math.max(cam.y - this.frame.groundY(cam.x, cam.z), 0);
		const reach = Math.max(4, this.height * 3) + agl * 2;
		const dir = this.camera.getWorldDirection(this.dir);
		const p = this.point;
		// lungo lo sguardo fino al terreno; se non lo tocca (si guarda l'orizzonte o il cielo), sotto la fine del tratto
		const step = Math.max(0.25, reach / 400);
		for (let t = 0; t <= reach; t += step) {
			p.copy(cam).addScaledVector(dir, t);
			if (p.y <= this.frame.groundY(p.x, p.z)) break;
		}
		const { e, n } = this.frame.toLV95(p.x, p.z);
		if (!this.frame.contains(e, n)) {
			this.onMessage("Qui il modello finirebbe fuori dall'area");
			return null;
		}
		const ground = this.frame.groundY(p.x, p.z);
		const roof = this.collider.surfaceBelow(this.above.set(p.x, ground + 250, p.z), 260);
		const base = roof !== null && roof > ground ? roof : ground;
		this.group.position.set(p.x, base + this.lift, p.z);
		// il davanti di un modello glTF è +Z
		this.group.rotation.y = Math.atan2(cam.x - p.x, cam.z - p.z);
		return this.group.position.distanceTo(cam);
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
	}

	private play(index: number) {
		const next = this.mixer!.clipAction(this.clips[index]);
		next.reset().play();
		if (this.action && this.action !== next) this.action.crossFadeTo(next, FADE, false);
		this.action = next;
		this.clipIndex = index;
	}

	private clear() {
		if (!this.root) return;
		this.mixer?.stopAllAction();
		this.mixer?.uncacheRoot(this.root);
		this.group.remove(this.root);
		dispose(this.root);
		this.root = this.mixer = this.action = null;
		this.clips = [];
	}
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
