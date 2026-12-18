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

import log4js from 'log4js';
import type { Observer } from 'rxjs';
import { APPLICATION_NAME, INGRID_META_INDEX } from '../../../../app/constants.js';
import { ElasticsearchCatalog } from '../../../catalog/elasticsearch/elasticsearch.catalog.js';
import type { CswSettings } from '../../../importer/csw/csw.settings.js';
import type { ImporterSettings } from '../../../importer/importer.settings.js';
import type { ImportLogMessage } from '../../../model/import.result.js';
import type { IndexDocument } from '../../../model/index.document.js';
import { ElasticsearchFactory } from '../../../persistence/elastic.factory.js';
import { validateDocument } from '../../../persistence/elastic.validation.js';
import type { BulkResponse, EsOperation } from '../../../persistence/elastic.utils.js';
import type { Bucket, BucketDocument } from '../../../model/bucket.js';
import { ConfigService } from '../../../services/config/ConfigService.js';
import { camelize, escapeXml } from '../../../utils/misc.utils.js';
import { ProfileFactoryLoader } from '../../profile.factory.loader.js';
import { createEsId, generateUuid } from '../ingrid.utils.js';
import { createIdfForWfs, isCsw, isDeprecatedIngridShape, isWfs, prioritizeAndFilter, resolveCoupling, sortByDocumentId } from './ingrid.bucket.utils.js';
import type { IngridIndexDocument } from '../model/index.document.js';
import type { IngridDeprecatedIndexDocument } from '../model/index.document.deprecated.js';
import { CodelistRepository } from '../utils/codelist.repository.js';

const log = log4js.getLogger(import.meta.filename);

export class IngridElasticsearchCatalog extends ElasticsearchCatalog {

    // private deduplicationMetadata: Map<string, DeduplicationMetadata>;
    private externalUuids: Set<string>;
    private schema: object | null = null;
    private themeFolders: Map<string, boolean> = new Map<string, boolean>();

    /**
     * This ElasticUtils instance connects to the Elasticsearch cluster configured for the InGrid-wide metadata index,
     * instead of the catalog-specific cluster used by the main ElasticUtils instance of this class (`this.elastic`).
     * This is necessary to gather the existing dataset metadata for deduplication and to update the metadata after import,
     * while the instance `this.elastic` is used for importing the datasets (potentially to a different cluster).
     */
    private get ingridMetaEsUtils() {
        return ElasticsearchFactory.getElasticUtils(ConfigService.getGeneralSettings().elasticsearch, this.summary);
    }

    private async ensureIngridMetaIndex(): Promise<void> {
        const isPresent = await this.ingridMetaEsUtils.isIndexPresent(INGRID_META_INDEX);
        if (typeof isPresent !== 'boolean') {
            throw new Error(`Could not determine whether ${INGRID_META_INDEX} exists (elasticsearch not reachable?)`);
        }
        if (!isPresent) {
            const mapping = ProfileFactoryLoader.get().getIndexMappings('ingrid-meta-mapping');
            const settings = ProfileFactoryLoader.get().getIndexSettings('ingrid-meta-settings');
            await this.ingridMetaEsUtils.prepareIndexWithName(INGRID_META_INDEX, mapping, settings);
        }
    }

    /**
     * Gather all metadata from configured aliases that are used for InGrid-wide deduplication.
     *
     * @param transactionHandle
     * @param importerSettings
     * @param observer
     */
    async prepareImport(transactionHandle: any, importerSettings: ImporterSettings, observer: Observer<ImportLogMessage>): Promise<void> {
        await super.prepareImport(transactionHandle, importerSettings, observer);
        // Schema validation now happens mapper-side, at document-build time (see ingridMapper.
        // createIndexDocument()), independent of any catalog - each document already carries its own
        // resolved $schema by the time it gets here. The one exception is the deprecated kinds, which
        // have no schema files yet and still rely on this catalog's own configured mappingFile. For
        // an unset or live (non-deprecated) mappingFile, this.schema stays null and the per-op
        // validation block in importIntoCatalog() below is skipped entirely - which is what lets one
        // catalog be fed by multiple live-kind datasources (see
        // specs/feature/9120-indexFormatValidation/spec.md FR-007) without either being rejected by a
        // schema chosen for just one of them.
        const mappingFile = this.settings.settings.mappingFile;
        const schemaName = ProfileFactoryLoader.get().getAvailableIndexMappings().find(o => o.value === mappingFile)?.schemaName;
        this.schema = schemaName?.endsWith('-deprecated') ? ProfileFactoryLoader.get().getIndexSchema(mappingFile) : null;

        await this.prepareCrossIngridDeduplication(observer);
        if (this.useThemeFolders(importerSettings)) {
            this.themeFolders.clear();
            await this.retrieveExistingThemes();
        }
    }

    protected getBucketQuery(importerSettings: ImporterSettings): string {
        if (importerSettings['wfsProfile'] == 'zdm') {
            return ProfileFactoryLoader.get().getPostgresQueries().getModifiedBuckets('zdm');
        }
        return super.getBucketQuery(importerSettings);
    }

    async importIntoCatalog(operations: EsOperation[]) {
        let validOps = operations;
        if (operations?.length && this.schema) {
            const schemaId = (this.schema as any).$id;
            validOps = [];
            for (const op of operations) {
                if (op.document && ['index', 'create', 'update'].includes(op.operation)) {
                    // $schema documents the JSON schema used for validation, determined by the mapping selected for this catalog
                    if (schemaId) {
                        op.document.$schema = schemaId;
                    }
                    const errors = validateDocument(op.document, this.schema);
                    if (errors.length) {
                        const msg = `Schema validation failed for ${op._id}: ${errors.join('; ')}`;
                        log.error(msg);
                        this.summary.errors.push({ type: 'app', error: msg });
                        continue;
                    }
                }
                validOps.push(op);
            }
        }
        await super.importIntoCatalog(validOps);
    }

    /**
     * Update ingrid meta index.
     *
     * @param transactionHandle
     * @param importerSettings
     * @param observer
     */
    async postImport(transactionHandle: any, importerSettings: ImporterSettings, observer: Observer<ImportLogMessage>): Promise<void> {
        if (this.useThemeFolders(importerSettings)) {
            await this.cleanupEmptyThemeFolders();
        }
        const esSettings = this.settings.settings;
        const index = (esSettings.prefix ?? '') + esSettings.index;
        const iPlugClass = `de.ingrid.iplug.${importerSettings.type.toLowerCase()}.dsc.${camelize(importerSettings.type)}.DscSearchPlug`;
        let entry = {
            "plugId": importerSettings.iPlugId,
            "indexId": index,
            "iPlugName": APPLICATION_NAME,
            "lastIndexed": new Date().toISOString(),
            "linkedIndex": index,
            "plugdescription": {
                "dataSourceName": importerSettings.dataSourceName,
                "provider": importerSettings.provider?.split(",")?.map(p => p.trim()),
                "dataType": importerSettings.datatype?.split(",")?.map(d => d.trim()),
                "partner": importerSettings.partner?.split(",")?.map(p => p.trim()),
                "ranking": [
                    "score"
                ],
                "iPlugClass": iPlugClass,
                "fields": [],
                "proxyServiceUrl": importerSettings.iPlugId,
                "useRemoteElasticsearch": true
            },
            "active": true
        }
        const meta = await this.ingridMetaEsUtils.search(INGRID_META_INDEX, {
                "query": {
                    "term": {
                        "plugId": {
                            "value": importerSettings.iPlugId,
                        }
                    }
                }
            }, false);
        if (meta.hits?.total?.value > 0) {
            entry = {
                ...meta.hits?.hits[0]._source,
                ...entry
            }
            await this.ingridMetaEsUtils.update(INGRID_META_INDEX, meta.hits?.hits[0]._id, entry, false);
        }
        else {
            await this.ingridMetaEsUtils.index(INGRID_META_INDEX, entry, false);
        }
    }

    async processBucket(bucket: Bucket<IndexDocument>, importerSettings: ImporterSettings): Promise<EsOperation[]> {
        let box: EsOperation[] = [];
        // find primary document
        let { entry, duplicates } = prioritizeAndFilter(bucket);
        if (!entry?.document) {
            return null;
        }
        let document = entry.document;

        // resolve CSW coupling
        if (isCsw(entry)) {
            for (let service of sortByDocumentId(bucket.operatingServices.values())) {
                if (isDeprecatedIngridShape(document)) {
                    this.resolveCouplingDeprecated(document as unknown as IngridDeprecatedIndexDocument, service);
                }
                else {
                    resolveCoupling(document as IngridIndexDocument, service);
                }
            }
        }

        // shortcut - if all documents in the bucket should be deleted, delete the document from ES
        let deleteDocument = entry.deleted != null;
        bucket.documents.forEach(duplicate => deleteDocument &&= duplicate.deleted != null);
        if (deleteDocument) {
            return [{ operation: 'delete', _index: this.settings.settings.index, _id: createEsId(document) }];
        }

        // harvester deduplication
        for (let [id, duplicate] of duplicates) {
            let old_id = createEsId(document);
            let duplicate_id = createEsId(duplicate.document);
            document = this.deduplicate(document, duplicate.document);
            let document_id = createEsId(document);
            // remove dataset with old_id if it differs from the newly created id
            if (old_id != document_id) {
                box.push({ operation: 'delete', _index: this.settings.settings.index, _id: old_id });
            }
            // remove data with duplicate _id if it differs from the newly created id
            if (duplicate_id != document_id) {
                box.push({ operation: 'delete', _index: this.settings.settings.index, _id: duplicate_id });
            }
        }

        // external deduplication
        // const externalDocument = this.deduplicationMetadata.get(document.uuid);
        // if (externalDocument) {
        //     // do not add document to index if it exists from another source, or from the same source but newer
        //     // in this case, directly return the box without adding the _index operation
        //     if (externalDocument.application != 'harvester' || externalDocument.modified >= entry.modified) {
        //         return box;
        //     }
        // }
        if (this.externalUuids.has(createEsId(document))) {
            box.push({ operation: 'delete', _index: this.settings.settings.index, _id: createEsId(document) });
            return box;
        }

        // handle WFS
        if (isWfs(entry)) {
            if (isDeprecatedIngridShape(document)) {
                this.createIdfForWfsDeprecated(document as unknown as IngridDeprecatedIndexDocument, duplicates);
            }
            else {
                createIdfForWfs(document as IngridIndexDocument, duplicates);
            }
        }

        // add theme ID as parent (only for Geo-MD, only in the deprecated InGrid format)
        if (this.useThemeFolders(importerSettings) && isDeprecatedIngridShape(document)) {
            const ingridMainDocument = document as unknown as IngridDeprecatedIndexDocument;
            // get theme IDs
            const themes = getDocumentThemes(ingridMainDocument);
            // for services, retrieve the theme from the linked dataset if none is supplied
            if (themes.length == 0 && ingridMainDocument.hierarchylevel == 'service') {
                for (const linked of bucket.operatingServices.values()) {
                    // TODO: operatingServices is mislabeled and can either hold services (as Distribution) or datasets (as IngridIndexDocument)
                    const dataset = linked as unknown as IngridDeprecatedIndexDocument;
                    if (dataset && dataset.hierarchylevel != 'service') {
                        themes.push(...getDocumentThemes(dataset));
                    }
                }
            }
            if (themes.length == 0) {
                log.warn(`No theme found for dataset ${ingridMainDocument.uuid} (${ingridMainDocument.title})`);
                themes.push({ id: '-1', value: 'Nicht zugeordnet' });
            }
            // TODO refactor this to use all theme IDs, not just the first
            // TODO this should be done for the new index format, in an appropriate field
            for await (const theme of themes) {
                const themeId = await this.createThemeAsFolder(theme.id, theme.value, importerSettings);
                ingridMainDocument.parent = { object_node: { obj_uuid: themeId } };
                break;
            }
        }

        box.push({ operation: 'index', _index: this.settings.settings.index, _id: createEsId(document), document });
        return box;
    }

    private async getExternalIndices(): Promise<string[]> {
        const { hits } = await this.ingridMetaEsUtils.search(INGRID_META_INDEX, {
            "_source": ["linkedIndex"],
            "query": {
                "bool": {
                    "filter": [
                        { "term": { "active": true } },
                        { "term": { "plugdescription.dataType.keyword": "metadata" } }
                    ],
                    "must_not": [
                        { "term": { "iPlugName.keyword": APPLICATION_NAME } }
                    ]
                }
            }
        }, false);
        const indices = hits.hits.map(hit => hit._source.linkedIndex);
        return indices;
    }

    /**
     * Deduplicate a dataset against a potential duplicate.
     *
     * @param document
     * @param duplicate
     * @returns the augmented dataset
     */
    private deduplicate(document: IndexDocument, duplicate: IndexDocument): IndexDocument {
        return document;
    }

    // deprecated-shape (IngridDeprecatedIndexDocument) equivalents of resolveCoupling()/createIdfForWfs()
    // (ingrid.bucket.utils.ts), ported from the pre-migration catalog (still live on main) - the old shape has no
    // `ingrid.cross_references`/`references`/`exports.iso`, coupling is expressed instead via
    // capabilities_url/refering/object_reference and an IDF cross-reference XML fragment built from
    // t01_object/t011_obj_serv* fields.
    private resolveCouplingDeprecated(document: IngridDeprecatedIndexDocument, additionalDoc: any) {
        if (!additionalDoc) {
            return;
        }
        if (additionalDoc.capabilities_url) {
            document.capabilities_url ??= [];
            document.capabilities_url.push(...additionalDoc.capabilities_url);
        }
        document.idf = this.addCrossReferenceDeprecated(document.idf, additionalDoc);
        if (additionalDoc.hierarchylevel == 'service') {
            // add service information to document (dataset)
            document.refering ??= { object_reference: [] };
            document.refering.object_reference ??= [];
            document.refering.object_reference.push(this.createObjRefDeprecated(additionalDoc, "3600"));
            document.refering_service_uuid ??= [];
            document.refering_service_uuid.push(additionalDoc.uuid + "@@" + additionalDoc.title + "@@" + additionalDoc.capabilities_url + "@@" + document.t011_obj_geo?.datasource_uuid);
        }
        else {
            // add dataset information to document (service)
            document.object_reference ??= [];
            document.object_reference.push(this.createObjRefDeprecated(additionalDoc, "3345"));
            if (!document.object_reference.some(obj_ref => obj_ref.special_ref == "3600")) {
                document.object_reference.push(this.createObjRefDeprecated(additionalDoc, "3600", true));
            }
        }
    }

    private addCrossReferenceDeprecated(idf: string, additionalDoc: any): string {
        let direction = additionalDoc.hierarchylevel == 'service' ? 'IN' : 'OUT';
        let crossReference = escapeIdf`
<idf:crossReference direction="${direction}" orig-uuid="${additionalDoc.uuid}" uuid="${additionalDoc.uuid}">
    <idf:objectName>${additionalDoc.title}</idf:objectName>
    <idf:attachedToField entry-id="3600" list-id="2000">Gekoppelte Daten</idf:attachedToField>
    <idf:objectType>${additionalDoc.t01_object?.obj_class}</idf:objectType>
    <idf:description>${additionalDoc.summary}</idf:description>`;
        if (additionalDoc.hierarchylevel == 'service') {
            let idx = additionalDoc.t011_obj_serv_operation?.findIndex(op => op.name?.toLowerCase() == 'getcapabilities');
            crossReference += escapeIdf`
    <idf:serviceType>${additionalDoc.t011_obj_serv?.type ?? ""}</idf:serviceType>
    <idf:serviceVersion>${additionalDoc.t011_obj_serv_version?.version_value ?? ""}</idf:serviceVersion>
    <idf:serviceOperation>${additionalDoc.t011_obj_serv_operation?.[idx]?.name ?? ""}</idf:serviceOperation>
    <idf:serviceUrl>${additionalDoc.t011_obj_serv_op_connpoint?.[idx]?.connect_point ?? ""}</idf:serviceUrl>`;
        }
        let addHtml = Array.isArray(additionalDoc.additional_html_1) ? additionalDoc.additional_html_1[0] : additionalDoc.additional_html_1;
        let browseGraphic = addHtml?.match(/<img src=["'](.*?)["'].*/)?.[1];
        if (browseGraphic) {
            crossReference += escapeIdf`
    <idf:graphicOverview>${browseGraphic}</idf:graphicOverview>`
        }
        else {
            crossReference += `
    <idf:graphicOverview/>`
        }
        crossReference += `
</idf:crossReference>`;
        return idf?.replace('</idf:idfMdMetadata>', `${crossReference}\n</idf:idfMdMetadata>`);
    }

    private createObjRefDeprecated(doc: any, special_ref: string, skeletonOnly: boolean = false) {
        return {
            obj_uuid: doc.uuid,
            obj_to_uuid: doc.uuid,
            obj_name: skeletonOnly ? "" : doc.title ?? "",
            obj_class: skeletonOnly ? "" : doc.hierarchylevel == 'service' ? "3" : "1",
            special_name: skeletonOnly ? "" : "Gekoppelte Daten",
            special_ref: special_ref,
            type: skeletonOnly ? "" : doc.t011_obj_serv?.type ?? "",
            version: skeletonOnly ? "" : doc.t011_obj_serv_version?.version_value ?? ""
        }
    }

    private createIdfForWfsDeprecated(document: IngridDeprecatedIndexDocument, duplicates: Map<string | number, BucketDocument<IndexDocument>>) {
        let features = [];
        for (let [id, entry] of duplicates) {
            let featureDocument = entry.document as unknown as IngridDeprecatedIndexDocument;
            if ((featureDocument as any).is_feature_type === false) {
                features.push(featureDocument.idf);
            }
        }
        document.idf = document?.idf?.replace('<h2>Features:</h2>', '<h2>Features:</h2>\n' + features.join('\n'));
    }

    private async prepareCrossIngridDeduplication(observer: Observer<ImportLogMessage>): Promise<void> {
        // ensure the InGrid-wide metadata index exists before it is used below (and later in postImport())
        await this.ensureIngridMetaIndex();
        // this.deduplicationMetadata = new Map<string, DeduplicationMetadata>();
        this.externalUuids = new Set<string>();

        const indices = await this.getExternalIndices();
        if (indices?.length == 0) {
            log.info(`No existing indices found that are not managed by InGrid Harvester, skipping InGrid-wide deduplication.`);
            return;
        }
        const total = await this.ingridMetaEsUtils.count(indices);

        // skip scrolling in case no documents exist, to avoid scrolling cleanup errors
        if (total == 0) {
            log.info(`No existing datasets found for indices ${indices}, skipping InGrid-wide deduplication.`);
            return;
        }

        // const scrollSearch = this.elastic.scroll<{ uuid: string, iPlugName: string, modified: Date }>(indices, ['uuid']);//, 'iPlugName', 'modified']);
        // TODO if necessary, implement slicing for scroll search
        const scrollSearch = this.ingridMetaEsUtils.scroll<{ uuid: string }>(indices, ['uuid']);//, 'iPlugName', 'modified']);
        let processed = 0;
        for await (const hit of scrollSearch) {
            // this.deduplicationMetadata.set(hit.uuid, {
            //     application: hit.iPlugName,
            //     modified: hit.modified
            // });
            this.externalUuids.add(hit.uuid);
            processed++;
            if (processed % 500 === 0 || processed === total) {
                const msg = 'Existierende Datensätze sammeln';
                log.info(`${msg}: ${processed}/${total}`);
                observer.next(this.summary.msgRunning(processed, total, msg));
            }
        }
    }

    private async retrieveExistingThemes(): Promise<void> {
        const themeGenerator = this.elastic.scroll<{ title: string, _id: string }>(
            this.settings.settings.index,
            ['title'],
            { bool: { filter: [{ match: { isfolder: 'true' } }] } }
        );
        for await (const hit of themeGenerator) {
            if (hit._id) {
                this.themeFolders.set(hit._id, false);
            }
        }
    }

    private async cleanupEmptyThemeFolders(): Promise<void> {
        if (this.themeFolders.size == 0) {
            return;
        }
        const folderIds = [...this.themeFolders.keys()];

        const index = this.settings.settings.index;
        try {
            const refreshResponse: any = await this.elastic.refresh(index);
            if (refreshResponse?._shards?.failed !== 0) {
                throw new Error('Elasticsearch could not refresh all theme-folder index shards.');
            }
            // aggregate to-be-kept folder IDs
            const response: any = await this.elastic.search(index, {
                size: 0,
                query: {
                    bool: {
                        filter: [{ terms: { 'parent.object_node.obj_uuid': folderIds } }],
                    },
                },
                aggs: {
                    usedFolders: {
                        terms: {
                            field: 'parent.object_node.obj_uuid',
                            size: folderIds.length,
                        },
                    },
                }
            });
            const aggregation = response?.aggregations?.usedFolders;
            if (response?.timed_out || response?._shards?.failed !== 0 || !Array.isArray(aggregation?.buckets) ||
                (aggregation.sum_other_doc_count ?? 0) > 0 || (aggregation.doc_count_error_upper_bound ?? 0) > 0) {
                throw new Error('Elasticsearch returned incomplete theme-folder reference results.');
            }
            const usedFolderIds: string[] = aggregation.buckets.map(bucket => bucket.key);
            const emptyFolderIds = folderIds.filter(id => !usedFolderIds.includes(id));
            for (const folderId of emptyFolderIds) {
                await this.elastic.addOperationChunksToBulk([{ operation: 'delete', _index: index, _id: folderId }]);
            }
            await this.elastic.sendBulkOperations(index);
            log.info(`Removed ${emptyFolderIds.length} empty theme folders from index ${index}.`);
        }
        catch (error) {
            log.error('Could not safely remove empty theme folders; skipping cleanup.', error);
        }
    }

    private async createThemeAsFolder(categoryId: string, theme: string, importerSettings: ImporterSettings): Promise<string> {
        const themeId = generateUuid(['theme', categoryId]);
        const existingThemeFolder = this.themeFolders.has(themeId);

        // create new (undefined) or update unprocessed (false) theme folders
        if (!this.themeFolders.get(themeId)) {
            const now = new Date();
            const codelist = CodelistRepository.getInstance();
            const themeDocument = {
                uuid: themeId,
                title: theme,
                iPlugId: importerSettings.iPlugId,
                partner: importerSettings.partner?.split(',').map(value => value.trim()),
                provider: importerSettings.provider?.split(',').map(value => value.trim()),
                organisation: codelist.getId('111', importerSettings.provider),
                datatype: importerSettings.datatype?.split(',').map(value => value.trim()) ?? ['dsc_ecs'],
                dataSourceName: importerSettings.dataSourceName,
                collection: {
                    name: importerSettings.dataSourceName
                },
                boost: importerSettings.boost,
                isfolder: 'true',
                modified: now,
                extras: {
                    metadata: {
                        harvested: now,
                        issued: now,
                        modified: now,
                        source: {
                            source_base: 'ingrid-harvester',
                            source_type: 'harvester'
                        },
                        merged_from: []
                    }
                },
                t01_object: {
                    id: themeId,
                    obj_uuid: themeId,
                    obj_class: '1000'
                }
            };

            if (existingThemeFolder) {
                await this.writeThemeFolder(themeId, themeDocument, 'index');
            }
            else {
                const result = await this.writeThemeFolder(themeId, themeDocument, 'create');
                const createResult = result?.response?.items?.[0]?.create;
                if (createResult?.status === 409) {
                    await this.writeThemeFolder(themeId, themeDocument, 'index');
                }
            }

            this.themeFolders.set(themeId, true);
        }
        return themeId;
    }

    private async writeThemeFolder(themeId: string, document: Partial<IngridDeprecatedIndexDocument>, operation: 'create' | 'index'): Promise<BulkResponse> {
        return this.elastic.bulkWithIndexName(this.settings.settings.index, null, [
            { [operation]: { _id: themeId } },
            document
        ]);
    }

    private useThemeFolders(importerSettings: ImporterSettings): boolean {
        const isOpendataCatalog = this.settings.settings.mappingFile?.includes('opendata');
        const isCswDatasource = importerSettings.type == 'CSW';
        const themeFoldersEnabled = (importerSettings as CswSettings).themeAsFolder === true;
        return !isOpendataCatalog && isCswDatasource && themeFoldersEnabled;
    }
}

function escapeIdf(literals: TemplateStringsArray, ...substitutions: any[]) {
    return literals.reduce((result, literal, i) => {
        const value = substitutions[i];
        const escaped = typeof value === 'string' ? escapeXml(value) : value;
        return result + literal + (escaped ?? '');
    }, '');
}

function getDocumentThemes(document: IngridDeprecatedIndexDocument): { id: string, value: string }[] {
    const codelistRepository = CodelistRepository.getInstance();
    return document?.t011_obj_topic_cat
        ?.map(topic => codelistRepository.getById('527', topic?.topic_category, 'de'))
        ?.filter(theme => Boolean(theme?.value)) ?? [];
}
