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

import type { DOMParser } from '@xmldom/xmldom';
import log4js from 'log4js';
import type { Observer } from 'rxjs';
import * as xpath from 'xpath';
import type { RecordEntity } from '../../model/entity.js';
import type { ImportLogMessage } from '../../model/import.result.js';
import type { IndexDocument } from '../../model/index.document.js';
import { ProfileFactoryLoader } from '../../profiles/profile.factory.loader.js';
import { HarvestRunCancelledError } from '../../utils/cancellation.utils.js';
import type { RequestOptions } from '../../utils/http-request.utils.js';
import { RequestDelegate } from '../../utils/http-request.utils.js';
import * as MiscUtils from '../../utils/misc.utils.js';
import { Importer } from '../importer.js';
import type { OaiXPaths } from './oai.paths.js';
import { oaiXPaths } from './oai.paths.js';
import { oaiDefaults, type OaiSettings } from './oai.settings.js';

const log = log4js.getLogger(import.meta.filename);
const logRequest = log4js.getLogger('requests');

export class OaiImporter extends Importer<OaiSettings> {

    protected domParser: DOMParser;
    protected requestDelegate: RequestDelegate;

    private xpaths: OaiXPaths;

    private totalRecords = 0;
    private numIndexDocs = 0;

    private OaiMapper;

    constructor(settings: OaiSettings) {
        super(settings);
        this.domParser = MiscUtils.getDomParser();
        const requestConfig = OaiImporter.createRequestConfig(this.settings);
        this.requestDelegate = new RequestDelegate(requestConfig);
        this.xpaths = oaiXPaths[this.settings.metadataPrefix?.toLowerCase()];
    }

    protected getDefaultSettings(): OaiSettings {
        return oaiDefaults;
    }

    // only here for documentation - use the "default" exec function
    async exec(observer: Observer<ImportLogMessage>): Promise<void> {
        await super.exec(observer);
    }

    protected async harvest(): Promise<number> {
        log.info(`Started requesting records`);
        let lastResumptionToken: string;
        while (true) {
            let resultsNode: Element;
            try {
                log.info('Requesting next records');
                let response = await this.requestDelegate.doRequest();
                let harvestTime = new Date();

                let responseDom = this.domParser.parseFromString(response, 'application/xml');
                resultsNode = responseDom.getElementsByTagName('ListRecords')[0];
                if (!resultsNode) {
                    throw new Error('Could not find ListRecords node in response DOM:\n' + responseDom?.toString());
                }

                let numReturned = resultsNode.getElementsByTagName('record').length;
                log.info(`Received ${numReturned} records from ${this.settings.sourceURL}`);
                await this.extractRecords(responseDom, harvestTime);
            }
            catch (e) {
                if (e instanceof HarvestRunCancelledError) {
                    throw e;
                }
                const message = `Error during OAI import, aborting harvest.\n${MiscUtils.truncateErrorMessage(e?.message ?? String(e))}`;
                log.error(message);
                throw new Error(message);
            }

            let resumptionTokenNode = resultsNode?.getElementsByTagName('resumptionToken')?.[0];
            let resumptionToken = resumptionTokenNode?.textContent;
            if (resumptionTokenNode) {
                this.totalRecords = parseInt(resumptionTokenNode.getAttribute('completeListSize'));
                let cursor = resumptionTokenNode.getAttribute('cursor');
                log.info(`Next cursor: ${cursor}/${this.totalRecords}`);
            }
            if (!resumptionToken) {
                log.info(`No resumption token found, finished requesting records`);
                break;
            }
            if (resumptionToken == lastResumptionToken) {
                log.warn(`Resumption token is the same as last one, finished requesting records`);
                break;
            }
            lastResumptionToken = resumptionToken;
            let requestConfig = OaiImporter.createRequestConfig(this.settings, resumptionToken);
            this.requestDelegate = new RequestDelegate(requestConfig);
        }
        this.database.sendBulkData();

        return this.numIndexDocs;
    }

    async extractRecords(xml: Document, harvestTime) {
        // import mapper class before parallel processing (dynamic import based on metadataPrefix)
        if (!this.OaiMapper) {
            this.OaiMapper = (await import(`./${this.settings.metadataPrefix}/oai.mapper.js`)).OaiMapper;
        }

        let promises = [];
        let records: HTMLCollectionOf<Element> = xml.getElementsByTagName('record');
        const recordArray = Array.from(records);

        await this.runInParallel(recordArray, async (recordElem, i) => {
            this.summary.numDocs++;
            let header = recordElem.getElementsByTagName('header').item(0);
            const uuid = MiscUtils.substringAfterLast((xpath.useNamespaces(this.xpaths.prefixMap)(this.xpaths.idElem, header, true) as Node)?.textContent, ':', true);

            let isDeleted: boolean = header.attributes.getNamedItem('status')?.textContent == 'deleted';
            if (!this.filterUtils.isIdAllowed(uuid) || isDeleted) {
                this.summary.skippedDocs.push(uuid);
                return;
            }
            let record = recordElem.getElementsByTagNameNS(this.xpaths.nsPrefix, this.xpaths.mdRoot).item(0);

            if (log.isDebugEnabled()) {
                log.debug(`Import document ${i + 1} from ${recordArray.length}`);
            }
            if (logRequest.isDebugEnabled()) {
                logRequest.debug("Record content: ", record.toString());
            }

            let mapper = this.getMapper(this.settings, header, record, harvestTime, this.summary);
            let documentFactory = ProfileFactoryLoader.get().getDocumentFactory(mapper);

            let doc: IndexDocument;
            try {
                doc = await documentFactory.createIndexDocument();
            }
            catch (e) {
                log.error('Error creating index document', e);
                this.summary.errors.push({ type: 'app', error: e.toString() });
                mapper.skipped = true;
            }

            if (!this.settings.dryRun && !mapper.shouldBeSkipped()) {
                let entity: RecordEntity = {
                    identifier: uuid,
                    source: this.settings.sourceURL,
                    catalog_ids: this.settings.catalogIds,
                    dataset: doc,
                    original_document: mapper.getHarvestedData()
                };
                promises.push(this.addEntityToBulk(entity));
            }
            else {
                this.summary.skippedDocs.push(uuid);
            }
            this.observer.next(this.summary.msgRunning(++this.numIndexDocs, this.totalRecords, this.getDownloadMessage()));
        });

        await Promise.allSettled(promises).catch(err => log.error('Error indexing OAI record', err));
    }

    getMapper(settings, header, record, harvestTime, summary) {
        return new this.OaiMapper(settings, header, record, harvestTime, summary);
    }

    static createRequestConfig(settings: OaiSettings, resumptionToken?: string): RequestOptions {
        let requestConfig: RequestOptions = {
            method: "GET",
            uri: settings.sourceURL,
            json: false,
            headers: RequestDelegate.cswRequestHeaders(),
            timeout: settings.timeout
        };

        if (!resumptionToken) {
            requestConfig.qs = {
                verb: 'ListRecords',
                metadataPrefix: settings.metadataPrefix,
                set: settings.set ?? ''
            };
            if (settings.from) {
                requestConfig.qs.from = settings.from;
            }
            if (settings.until) {
                requestConfig.qs.until = settings.until;
            }
        }
        else {
            requestConfig.qs = {
                verb: 'ListRecords',
                resumptionToken: resumptionToken
            };
        }

        return requestConfig;
    }

    static createResumption(resumptionToken: string) {
        return {
            resumptionToken: resumptionToken
        }
    }
}
