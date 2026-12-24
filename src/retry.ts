// Nuovi tentativi per i file del fondale e degli alberi. Un download che cade per colpa della rete si
// ritenta con attese crescenti, e subito quando il browser dice che la rete è tornata. Un file che manca
// o è in un formato diverso non si ritenta: riprovare non cambierebbe niente.

/** Attese in secondi dopo il primo, il secondo e il terzo fallimento; dal quarto in poi sempre l'ultima. */
const WAIT_SECONDS = [2, 5, 15, 60];

/** Errore che riprovando non passa. */
export class PermanentError extends Error {}

/** I tentativi di un download; i tempi sono millisecondi di `performance.now()`. */
export interface Attempts {
	failures: number;
	failedAt: number;
	retryAt: number; // Infinity: non si ritenta
}

export const newAttempts = (): Attempts => ({ failures: 0, failedAt: 0, retryAt: 0 });

let onlineAt = -1;
if (typeof window !== 'undefined') {
	window.addEventListener('online', () => {
		onlineAt = performance.now();
	});
}

/** Scarica un file dei dati. Errori di rete, 408, 429 e 5xx passano riprovando; il resto (un 404) no. */
export async function fetchData(url: string): Promise<Response> {
	const res = await fetch(url);
	if (res.ok) return res;
	if (res.status === 408 || res.status === 429 || res.status >= 500) throw new Error(`risposta ${res.status}`);
	throw new PermanentError(`risposta ${res.status}`);
}

/**
 * Registra un tentativo fallito e fissa quando riprovare. Restituisce true se va scritto in console: il
 * primo fallimento e quello definitivo, non ogni tentativo andato male mentre la rete manca.
 */
export function recordFailure(attempts: Attempts, err: unknown): boolean {
	attempts.failures++;
	attempts.failedAt = performance.now();
	const permanent = err instanceof PermanentError;
	attempts.retryAt = permanent ? Infinity : attempts.failedAt + 1000 * WAIT_SECONDS[Math.min(attempts.failures, WAIT_SECONDS.length) - 1];
	return permanent || attempts.failures === 1;
}

export const isPermanent = (attempts: Attempts) => attempts.retryAt === Infinity;

/** È ora di riprovare: è passata l'attesa, oppure nel frattempo è tornata la rete. */
export function retryDue(attempts: Attempts, now: number): boolean {
	return now >= attempts.retryAt || (!isPermanent(attempts) && onlineAt > attempts.failedAt);
}

/** Aspetta il momento di riprovare, per chi non ha un ciclo che controlla `retryDue` a ogni frame. */
export function untilRetry(attempts: Attempts): Promise<void> {
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			window.removeEventListener('online', finish);
			resolve();
		};
		const timer = setTimeout(finish, Math.max(0, attempts.retryAt - performance.now()));
		window.addEventListener('online', finish);
	});
}
