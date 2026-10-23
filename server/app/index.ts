/*
 * ==================================================
 * ingrid-harvester
 * ==================================================
 * Copyright (C) 2017 - 2024 wemove digital solutions GmbH
 * ==================================================
 * Licensed under the EUPL, Version 1.2 or - as soon they will be
 * approved by the European Commission - subsequent versions of the
 * EUPL (the "Licence");
 *
 * You may not use this work except in compliance with the Licence.
 * You may obtain a copy of the Licence at:
 *
 * https://joinup.ec.europa.eu/collection/eupl/eupl-text-eupl-12
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the Licence is distributed on an "AS IS" basis,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the Licence for the specific language governing permissions and
 * limitations under the Licence.
 * ==================================================
 */

import { PlatformExpress } from '@tsed/platform-express';
import { readdir } from 'fs/promises';
import log4js from 'log4js';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { HealthCtrl } from './controllers/HealthCtrl.js';
import { LogMiddleware } from './middlewares/LogMiddleware.js';
import { createRelativePath, Server } from './server.js';
import type { Dirent } from 'fs';

const log = log4js.getLogger(import.meta.filename);

async function bootstrap() {
    let baseURL = process.env.BASE_URL ?? '/';
    try {
        // register controllers, middleware, services and sockets by importing them
        const [controllers, middlewares, services, sockets] = await Promise.all([
            importDir(`${import.meta.dirname}/controllers`),
            importDir(`${import.meta.dirname}/middlewares`),
            importDir(`${import.meta.dirname}/services`),
            importDir(`${import.meta.dirname}/sockets`)
        ]);
        // mount controllers at endpoint `${baseURL}/rest` and health check controller at `${baseURL}`
        const platform = await PlatformExpress.bootstrap(Server, {
            mount: {
                [createRelativePath(baseURL, 'rest')]: controllers.filter(c => c.name != HealthCtrl.name),
                [createRelativePath(baseURL)]: [ HealthCtrl ]
            },
            imports: [
                ...middlewares,
                ...services,
                ...sockets
            ],
            middlewares: [
                // only make LogMiddleware global
                LogMiddleware
            ]
        });
        await platform.listen();
        log.info('Server started...');
    }
    catch (err) {
        log.error(err);
    }
}

async function importDir(dir: string): Promise<any[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    const results: any[] = [];

    const endsWith = (entry: Dirent<string>, ...suffixes: string[]) => {
        return suffixes.some(suffix => entry.name.endsWith(suffix));
    };

    for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...await importDir(fullPath));
        }
        else if (entry.isFile()
            && endsWith(entry, '.ts', '.js')
            && !endsWith(entry, '.d.ts', '.spec.ts', '.test.ts')
        ) {
            const fileUrl = pathToFileURL(fullPath).href;
            const mod = await import(fileUrl);
            results.push(...Object.values(mod).filter(v => v && typeof v === 'function' && /^\s*class\b/.test(v.toString())));
        }
    }
    return results;
}

bootstrap();
