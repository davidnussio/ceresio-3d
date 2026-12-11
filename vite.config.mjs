import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineConfig } from 'vite';

// Versione dei dati in public/data: un'impronta del loro contenuto, aggiunta come ?v=… agli indirizzi.
// GitHub Pages lascia tenere ogni file al browser per 10 minuti; dopo un deploy con dati nuovi gli
// indirizzi cambiano e il browser non può usare i file vecchi (né mescolarli con i nuovi).
async function dataVersion(dir = 'public/data') {
	const hash = createHash('sha1');
	let files;
	try {
		files = (await readdir(dir, { recursive: true, withFileTypes: true }))
			.filter((f) => f.isFile())
			.map((f) => join(f.parentPath, f.name))
			.sort();
	} catch {
		return 'nodata';
	}
	for (const file of files) hash.update(file).update(await readFile(file));
	return hash.digest('hex').slice(0, 10);
}

export default defineConfig(async () => {
	const version = await dataVersion();
	return {
		define: { __DATA_VERSION__: JSON.stringify(version) },
		plugins: [
			{
				name: 'data-version',
				transformIndexHtml: (html) => html.replaceAll('__DATA_VERSION__', version),
			},
		],
	};
});
