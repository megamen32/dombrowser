import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
const target=new URL('../engine/vendor/bezbrowser-webmcp.js',import.meta.url);
const bytes=await readFile(process.argv[2]?resolve(process.argv[2]):target);
if(createHash('sha256').update(bytes).digest('hex')!=='8146b6c303923ac9f5e4f00793bc1373665f8515c6d4ab305ed99b712bfe884a')throw Error('Expected megamen32/bezbrowser 1.0.1 packages/browser-core/v1/bezbrowser.js');
if(process.argv[2])await writeFile(target,bytes);
