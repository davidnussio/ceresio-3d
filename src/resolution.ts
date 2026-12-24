import type { WebGLRenderer } from 'three';

/**
 * Risoluzione adattiva. Buona parte della scena costa per pixel (ombre, ortofoto e finestre si calcolano
 * nel fragment shader, su un buffer HDR con MSAA): quando la scheda grafica non tiene il passo si
 * disegnano meno pixel per punto dello schermo, a scatti di un quarto, e si risale quando c'è margine.
 * L'obiettivo sono 55–60 frame al secondo: su uno schermo più veloce non si toglie nitidezza per andare
 * oltre.
 *
 * Meno pixel aiutano solo se il limite sono i pixel. Dopo ogni scatto in giù si guarda quanto è sceso
 * il tempo per frame: se è sceso poco (il limite è altrove: geometria, ombre, il codice) lo scatto si
 * annulla e per un po' non si riprova, così non si perde nitidezza per niente.
 *
 * Il tempo della scheda grafica si legge con EXT_disjoint_timer_query_webgl2, dove c'è: dice quanto
 * margine resta anche quando lo schermo ferma il conto a 60. Dove manca si guarda l'intervallo tra i
 * frame, e per risalire si prova: se dopo lo scatto il ritmo cala si torna indietro e si aspetta il
 * doppio prima di riprovare.
 *
 * Si misura a finestre di qualche decina di frame. Si scende solo se il limite è la scheda grafica
 * (un frame lento per colpa del codice non migliora con meno pixel), solo dopo due finestre lente di
 * fila e non nei primi secondi, quando i frame sono lenti per i caricamenti. Si sale solo guardando
 * frame in cui la vista cambiava: a camera ferma le ombre non si ridisegnano e il frame costa meno.
 */
const STEP = 0.25;
const WINDOW = 60; // frame per misura
const WARM_UP = 240; // frame da lasciar passare dopo che la scena si è mostrata
const TARGET_MS = 1000 / 60;
export const SLOW_MS = 1000 / 55; // sotto i 55 frame al secondo si scende
const GPU_HIGH = 0.9 * TARGET_MS;
const GPU_LOW = 0.62 * TARGET_MS; // margine con cui si risale: il costo cresce al più con il numero di pixel
const MIN_GAIN = 0.08; // uno scatto in giù deve togliere almeno questa parte del tempo per frame
const HOLD_SECONDS = 20; // dopo uno scatto inutile, quanto si aspetta prima di riprovare (poi il doppio)
const HOLD_MAX = 300;
const PROBE_SECONDS = 6;
const PROBE_MAX = 90;

export function createResolution(renderer: WebGLRenderer, max: number, apply: (ratio: number) => void) {
	const min = Math.max(0.75, max / 2);
	const gl = renderer.getContext() as WebGL2RenderingContext;
	const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
	const queries: WebGLQuery[] = [];
	let open: WebGLQuery | null = null;

	let ratio = max;
	let running = false;
	let locked = false;
	let last = 0;
	let frames = 0;
	let moving = 0;
	let sumDt = 0;
	let sumJs = 0;
	let sumGpu = 0;
	let gpuSamples = 0;
	let gpuMs = 0; // media mobile, per chi vuole guardarla
	let settle = 0; // frame da saltare dopo un cambio: i buffer nuovi falsano la misura
	// ultimo scatto in giù, da giudicare alla prossima misura fatta nelle stesse condizioni
	let trial: { from: number; cost: number; inMotion: boolean; windows: number } | null = null;
	let floor = min; // sotto qui non si scende finché non scade `floorUntil`
	let floorUntil = 0;
	let hold = HOLD_SECONDS;
	let wait = PROBE_SECONDS; // secondi di ritmo pieno prima di provare a risalire (senza timer)
	let steady = 0;
	let probing = false;
	let slow = 0; // finestre lente di fila

	const reset = () => {
		frames = moving = sumDt = sumJs = sumGpu = gpuSamples = 0;
	};
	const set = (next: number) => {
		ratio = Math.min(max, Math.max(min, next));
		apply(ratio);
		settle = 20;
		steady = 0;
		reset();
	};

	return {
		get ratio() {
			return ratio;
		},
		get gpuTimer() {
			return timer !== null;
		},
		/** Tempo della scheda grafica per frame, in ms (media mobile); 0 dove il timer manca. */
		get gpuMs() {
			return gpuMs;
		},
		/** Ferma l'adattamento su una densità (per confronti, dalla console in sviluppo); senza argomento lo riprende. */
		lock(fixed?: number) {
			locked = fixed !== undefined;
			trial = null;
			if (fixed !== undefined && fixed !== ratio) {
				ratio = fixed;
				apply(ratio);
			}
			settle = 20;
			reset();
		},
		/** Non mescolare tempi misurati con profili diversi. */
		profileChanged() {
			trial = null;
			slow = steady = 0;
			probing = false;
			settle = Math.max(settle, 20);
			reset();
		},
		/** Da quando la scena si vede: prima i frame sono pieni di caricamenti. */
		start() {
			running = true;
			settle = WARM_UP;
			reset();
		},
		/** Inizio del frame: apre la misura del tempo della scheda grafica. */
		begin() {
			if (!timer || !running || open || queries.length > 2) return;
			open = gl.createQuery();
			if (open) gl.beginQuery(timer.TIME_ELAPSED_EXT, open);
		},
		/** Fine del frame. `jsMs`: tempo passato nel codice; `viewChanged`: la vista è cambiata in questo frame. */
		end(jsMs: number, viewChanged: boolean, allowLower = true) {
			if (timer && open) {
				gl.endQuery(timer.TIME_ELAPSED_EXT);
				queries.push(open);
				open = null;
			}
			if (timer && queries.length && gl.getQueryParameter(queries[0], gl.QUERY_RESULT_AVAILABLE)) {
				const query = queries.shift()!;
				if (!gl.getParameter(timer.GPU_DISJOINT_EXT) && settle === 0) {
					const ms = (gl.getQueryParameter(query, gl.QUERY_RESULT) as number) / 1e6;
					gpuMs += (ms - gpuMs) * (gpuMs ? 0.1 : 1);
					sumGpu += ms;
					gpuSamples++;
				}
				gl.deleteQuery(query);
			}
			const now = performance.now();
			const dt = now - last;
			last = now;
			if (settle > 0) {
				settle--;
				return;
			}
			if (!running || locked || document.hidden) return;
			if (dt > 250) return; // una pausa (scheda in secondo piano, un caricamento) non è una misura
			frames++;
			sumDt += dt;
			sumJs += jsMs;
			if (viewChanged) moving++;
			if (frames < WINDOW) return;

			const avg = sumDt / frames;
			const js = sumJs / frames;
			const gpu = gpuSamples > WINDOW / 4 ? sumGpu / gpuSamples : null;
			const inMotion = moving > frames / 2;
			reset();

			// lo scatto in giù di prima ha reso? Si confronta con una misura nelle stesse condizioni
			if (trial) {
				const judged = trial;
				if (judged.inMotion !== inMotion && ++judged.windows < 4) return;
				trial = null;
				if (judged.inMotion === inMotion && (judged.cost - avg) / judged.cost < MIN_GAIN) {
					floor = judged.from;
					floorUntil = now + hold * 1000;
					hold = Math.min(HOLD_MAX, hold * 2);
					set(judged.from);
					return;
				}
			}
			if (now > floorUntil) floor = min;

			const lower = allowLower && ratio - STEP >= floor - 1e-6;
			const higher = ratio + STEP <= max + 1e-6;
			// il limite è la scheda grafica se lo dice il timer oppure se il codice occupa poco del frame
			const gpuBound = gpu !== null ? gpu > GPU_HIGH : js < 0.55 * avg;
			slow = avg > SLOW_MS && gpuBound ? slow + 1 : 0;
			if (lower && (slow > 1 || (slow && probing))) {
				if (probing) wait = Math.min(PROBE_MAX, wait * 2); // la prova in su è fallita: la prossima più tardi
				probing = false;
				slow = 0;
				trial = { from: ratio, cost: avg, inMotion, windows: 0 };
				set(ratio - STEP);
				return;
			}
			if (slow) return;
			probing = false;
			if (!higher || !inMotion) return;
			if (gpu !== null) {
				if (gpu * ((ratio + STEP) / ratio) ** 2 < GPU_LOW && avg < SLOW_MS) set(ratio + STEP);
				return;
			}
			// senza timer: dopo un po' di ritmo pieno si prova uno scatto in su
			steady = avg < TARGET_MS * 1.06 ? steady + avg * WINDOW : 0;
			if (steady > wait * 1000) {
				probing = true;
				set(ratio + STEP);
			}
		},
	};
}
