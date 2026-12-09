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
import type { Bucket, PrioritizedBucket } from '../../../model/bucket.js';
import type { ImportLogMessage } from '../../../model/import.result.js';
import type { IndexDocument } from '../../../model/index.document.js';
import { ElasticsearchFactory } from '../../../persistence/elastic.factory.js';
import type { BulkResponse, EsOperation } from '../../../persistence/elastic.utils.js';
import { ConfigService } from '../../../services/config/ConfigService.js';
import { camelize, escapeXml } from '../../../utils/misc.utils.js';
import { ProfileFactoryLoader } from '../../profile.factory.loader.js';
import { createEsId, generateUuid } from '../ingrid.utils.js';
import type { IngridIndexDocument } from '../model/index.document.js';
import { CodelistRepository } from '../utils/codelist.repository.js';

const log = log4js.getLogger(import.meta.filename);

export class IngridElasticsearchCatalog extends ElasticsearchCatalog {

    // private deduplicationMetadata: Map<string, DeduplicationMetadata>;
    private externalUuids: Set<string>;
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
        let { mainDocument, documents } = this.prioritizeAndFilter(bucket);
        if (!mainDocument) {
            return null;
        }

        // resolve CSW coupling
        if (isCsw(mainDocument) && 'capabilities_url' in mainDocument) {
            for (const [id, service] of bucket.operatingServices) {
                this.resolveCoupling(mainDocument as IngridIndexDocument, service);
            }
        }

        // shortcut - if all documents in the bucket should be deleted, delete the document from ES
        let deleteDocument = mainDocument.extras.metadata.deleted != null;
        bucket.documents.forEach(duplicate => deleteDocument &&= duplicate.extras.metadata.deleted != null);
        if (deleteDocument) {
            return [{ operation: 'delete', _index: this.settings.settings.index, _id: mainDocument.uuid }];
        }

        // harvester deduplication
        for (const [id, duplicate] of documents) {
            const old_id = createEsId(mainDocument);
            const duplicate_id = createEsId(duplicate);
            mainDocument = this.deduplicate(mainDocument, duplicate);
            const document_id = createEsId(mainDocument);
            mainDocument.extras.metadata.merged_from.push(duplicate_id);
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
        //     if (externalDocument.application != 'harvester' || externalDocument.modified >= document.extras.metadata.modified) {
        //         return box;
        //     }
        // }
        if (this.externalUuids.has(mainDocument.uuid)) {
            box.push({ operation: 'delete', _index: this.settings.settings.index, _id: createEsId(mainDocument) });
            return box;
        }

        // handle WFS
        if (isWfs(mainDocument)) {
            this.createIdfForWfs(mainDocument as IngridIndexDocument, documents as Map<string | number, IngridIndexDocument>);
        }

        // add theme ID as parent (only for Geo-MD)
        if (this.useThemeFolders(importerSettings)) {
            const ingridMainDocument = mainDocument as IngridIndexDocument;
            // get theme IDs
            const themes = getDocumentThemes(ingridMainDocument);
            // for services, retrieve the theme from the linked dataset if none is supplied
            if (themes.length == 0 && ingridMainDocument.hierarchylevel == 'service') {
                for (const linked of bucket.operatingServices.values()) {
                    // TODO: operatingServices is mislabeled and can either hold services (as Distribution) or datasets (as IngridIndexDocument)
                    const dataset = linked as unknown as IngridIndexDocument;
                    if (dataset && dataset.hierarchylevel != 'service') {
                        themes.push(...getDocumentThemes(dataset));
                    }
                }
            }
            if (themes.length == 0) {
                log.warn(`No theme found for dataset ${mainDocument.uuid} (${ingridMainDocument.title})`);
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

        box.push({ operation: 'index', _index: this.settings.settings.index, _id: createEsId(mainDocument), document: mainDocument });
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

    private prioritizeAndFilter(bucket: Bucket<IndexDocument>): PrioritizedBucket<IndexDocument> {
        let mainDocument: IndexDocument;
        const documents: Map<string | number, IndexDocument> = new Map<string | number, IndexDocument>();

        // Special case for WFS: if bucket contains ONLY WFS documents and there is a feature type document,
        // it should be the main document.
        let allWfs = true;
        let featureTypeDocId: string | number = null;

        for (const [id, document] of bucket.documents) {
            if (!isWfs(document)) {
                allWfs = false;
            }
            if ((document as any).is_feature_type === true) {
                featureTypeDocId = id;
            }
        }

        if (allWfs && featureTypeDocId !== null) {
            mainDocument = bucket.documents.get(featureTypeDocId);
            for (let [id, document] of bucket.documents) {
                if (id !== featureTypeDocId) {
                    documents.set(id, document);
                }
            }
        }
        else {
            for (let [id, document] of bucket.documents) {
                if (mainDocument == null) {
                    mainDocument = document;
                }
                else {
                    documents.set(id, document);
                }
            }
        }

        return { mainDocument, documents };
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

    private resolveCoupling(document: IngridIndexDocument, additionalDoc: any) {
        if (!additionalDoc) {
            return;
        }

        if (additionalDoc.capabilities_url) {
            document.capabilities_url ??= [];
            document.capabilities_url.push(...additionalDoc.capabilities_url);
        }
        document.idf = this.addCrossReference(document.idf, additionalDoc);
        if (additionalDoc.hierarchylevel == 'service') {
            // add service information to document (dataset)
            document.refering ??= { object_reference: [] };
            document.refering.object_reference ??= [];
            document.refering.object_reference.push(this.createObjRef(additionalDoc, "3600"));
            document.refering_service_uuid ??= [];
            document.refering_service_uuid.push(additionalDoc.uuid+"@@"+additionalDoc.title+"@@"+additionalDoc.capabilities_url+"@@"+document.t011_obj_geo.datasource_uuid);
        }
        else {
            // add dataset information to document (service)
            document.object_reference ??= [];
            document.object_reference.push(this.createObjRef(additionalDoc, "3345"));
            if (!document.object_reference.some(obj_ref => obj_ref.special_ref == "3600")) {
                document.object_reference.push(this.createObjRef(additionalDoc, "3600", true));
            }
        }
    }

    private addCrossReference(idf: string, additionalDoc: IngridIndexDocument): string {
        let direction = additionalDoc.hierarchylevel == 'service' ? 'IN' : 'OUT';
        // let objectType = additionalDoc.hierarchylevel == 'service' ? 3 : 1;
        let crossReference = escapeIdf`
<idf:crossReference direction="${direction}" orig-uuid="${additionalDoc.uuid}" uuid="${additionalDoc.uuid}">
    <idf:objectName>${additionalDoc.title}</idf:objectName>
    <idf:attachedToField entry-id="3600" list-id="2000">Gekoppelte Daten</idf:attachedToField>
    <idf:objectType>${additionalDoc.t01_object.obj_class}</idf:objectType>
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
        return idf.replace('</idf:idfMdMetadata>', `${crossReference}\n</idf:idfMdMetadata>`);
    }

    private createObjRef(doc: IngridIndexDocument, special_ref: string, skeletonOnly: boolean = false) {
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

    private createIdfForWfs(document: IngridIndexDocument, duplicates: Map<string | number, IngridIndexDocument>) {
        // create idf
        let features = [];
        for (let [id, featureDocument] of duplicates) {
            if ((featureDocument as any).is_feature_type === false) {
                features.push(featureDocument.idf);
            }
        }
        document.idf = document.idf.replace('<h2>Features:</h2>', '<h2>Features:</h2>\n' + features.join('\n'));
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

    private async writeThemeFolder(themeId: string, document: Partial<IngridIndexDocument>, operation: 'create' | 'index'): Promise<BulkResponse> {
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

function isCsw(document: IndexDocument): boolean {
    return document.extras?.metadata?.source?.source_type === 'csw';
}

function isWfs(document: IndexDocument): boolean {
    return document.extras?.metadata?.source?.source_type === 'wfs';
}

function escapeIdf(literals: TemplateStringsArray, ...substitutions: any[]) {
    return literals.reduce((result, literal, i) => {
        const value = substitutions[i];
        const escaped = typeof value === 'string' ? escapeXml(value) : value;
        return result + literal + (escaped ?? '');
    }, '');
}

function getDocumentThemes(document: IngridIndexDocument): { id: string, value: string }[] {
    const codelistRepository = CodelistRepository.getInstance();
    return document?.t011_obj_topic_cat
        ?.map(topic => codelistRepository.getById('527', topic?.topic_category, 'de'))
        ?.filter(theme => Boolean(theme?.value)) ?? [];
}
