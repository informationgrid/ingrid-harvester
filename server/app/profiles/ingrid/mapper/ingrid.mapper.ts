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

import type { ElasticsearchCatalogSettings } from '@shared/catalog.js';
import * as crypto from "crypto";
import log4js from 'log4js';
import type { CkanMapper } from "../../../importer/ckan/ckan.mapper.js";
import type { CswMapper } from "../../../importer/csw/csw.mapper.js";
import type { DcatapMapper } from '../../../importer/dcatap/dcatap.mapper.js';
import type { DcatapdeMapper } from '../../../importer/dcatapde/dcatapde.mapper.js';
import type { GenesisMapper } from '../../../importer/genesis/genesis.mapper.js';
import type { ImporterSettings } from '../../../importer/importer.settings.js';
import type { ToElasticMapper } from '../../../importer/to.elastic.mapper.js';
import type { WfsMapper } from '../../../importer/wfs/wfs.mapper.js';
import type { Distribution } from "../../../model/distribution.js";
import type { DocumentFactory } from "../../../model/index.document.factory.js";
import type {
    IndexContact,
    IndexKeyword,
    IndexReference,
    IndexSpatial,
    IndexTemporal
} from '../../../model/index.document.js';
import { CatalogService } from '../../../services/catalog/CatalogService.js';
import { ProfileFactoryLoader } from '../../profile.factory.loader.js';
import type {
    IngridConformanceResult,
    IngridDataQuality,
    IngridDocumentType,
    IngridIndexDocument,
    IngridLicense,
    IngridSpatialRepresentation,
    IngridSpecific
} from "../model/index.document.js";
import type { IngridOpendataDistribution, IngridOpendataIndexDocument, IngridOpendataSpecific } from "../model/opendataindex.document.js";
import type { IngridDeprecatedIndexDocument } from "../model/index.document.deprecated.js";
import type { IngridOpendataDeprecatedIndexDocument } from "../model/opendataindex.document.deprecated.js";
import { CodelistRepository } from '../utils/codelist.repository.js';

export type ingridMapperType = CswMapper | CkanMapper | DcatapMapper | DcatapdeMapper | WfsMapper | GenesisMapper;

export const DOCUMENT_KINDS = ['ingrid', 'opendata', 'ingrid-deprecated', 'opendata-deprecated'] as const;
export type DocumentKind = typeof DOCUMENT_KINDS[number];

type IngridMapperIndexDocument = IngridIndexDocument | IngridOpendataIndexDocument | IngridDeprecatedIndexDocument | IngridOpendataDeprecatedIndexDocument;

export abstract class ingridMapper<M extends ingridMapperType>
    implements DocumentFactory<IngridMapperIndexDocument>, ToElasticMapper<IngridMapperIndexDocument> {

    readonly baseMapper: M;

    private _log = log4js.getLogger();

    constructor(baseMapper: M) {
        this.baseMapper = baseMapper;
    }

    // TODO make abstract
    createCswIsoDocument(): string {
        return null;
    }

    // TODO make abstract
    createDcatapdeDocument(): string {
        return null;
    }

    getDocumentKind(): DocumentKind {
        return this.resolveMappingHint() ?? this.getDefaultDocumentKind();
    }

    // --- Deprecated index formats (ingrid-deprecated, opendata-deprecated) ---------------------------
    // Remove resolveMappingHint() and getCatalogIndexFormat() together with the deprecated formats;
    // getDocumentKind() then just returns getDefaultDocumentKind().
    // The new index format is never chosen implicitly: no catalog, or only catalogs that do not read
    // the index document (CSW, Piveau), means the deprecated format.
    private resolveMappingHint(): DocumentKind | undefined {
        const deprecatedKind = `${this.getDefaultDocumentKind()}-deprecated` as DocumentKind;
        if (!this.getDocumentBuilders()[deprecatedKind]) {
            return undefined;
        }
        const formats = new Set((this.baseMapper.settings.catalogIds ?? [])
            .map(catalogId => this.getCatalogIndexFormat(catalogId))
            .filter(format => format));
        if (formats.size > 1) {
            throw new Error(`Catalogs [${this.baseMapper.settings.catalogIds}] mix the deprecated index format with the new index format ('index-mapping' / directus); a single mapper invocation cannot build documents for both.`);
        }
        return formats.has('index-mapping') ? undefined : deprecatedKind;
    }

    // index format a catalog expects; undefined = the catalog does not read the index document (CSW, Piveau)
    private getCatalogIndexFormat(catalogId: number): 'deprecated' | 'index-mapping' | undefined {
        const catalog = CatalogService.getCatalogSettings(catalogId) as Partial<ElasticsearchCatalogSettings>;
        switch (catalog?.type) {
            case 'directus':
                return 'index-mapping';
            case 'elasticsearch': {
                const mappingFile = catalog.settings?.mappingFile;
                if (!mappingFile) {
                    return 'deprecated';
                }
                const option = ProfileFactoryLoader.get().getAvailableIndexMappings().find(o => o.value === mappingFile);
                if (!option) {
                    throw new Error(`Catalog ${catalogId} has an unknown mappingFile "${mappingFile}"`);
                }
                return option.schemaName?.endsWith('-deprecated') ? 'deprecated' : 'index-mapping';
            }
            default:
                return undefined;
        }
    }

    getSchemaName(): string {
        return this.getDocumentKind();
    }

    protected abstract getDefaultDocumentKind(): DocumentKind;

    private async buildCommonFields() {
        const modified = this.getModifiedDate()?.toISOString() ?? null;
        return {
            ...this.getCustomEntries(),
            id: this.getGeneratedId(),
            $schema: undefined, // overwritten in createIndexDocument() once the resolved DocumentKind's JSON schema is known
            metadata: {
                data_type: 'INGRID' as const,
                // ISO 19139 / DCAT-AP have no creation date of the metadata record (x-transform: null);
                // the UmweltNAVI Ingest API requires a value (it drops null and then fails on the missing key)
                // -> fall back to the modification date
                created: modified,
                modified,
                partner: this.baseMapper.settings.partner?.split(',').map(p => p.trim())[0],
                provider: this.baseMapper.settings.provider?.split(',').map(p => p.trim())[0],
                language: this.getMetadataLanguage(),
                datasource: {
                    id: this.baseMapper.settings.dataSourceName,
                    name: this.baseMapper.settings.dataSourceName,
                    type: this.baseMapper.getMetadataSourceType(),
                }
            },
            title: this.getTitle(),
            sort_uuid: this.getSortUuid(),
            description: this.getDescription(),
            language: this.getLanguage(),
            contacts: await this.getContacts(),
            spatials: this.getSpatials(),
            temporal: this.getTemporal(),
            keywords: this.getKeywords(),
            references: this.getReferences(),
        };
    }

    private async buildIngridDocument(): Promise<IngridIndexDocument> {
        const common = await this.buildCommonFields();
        return {
            ...common,
            exports: { iso: this.getIso() },
            ingrid: this.getIngrid(),
            crs: this.getCrs(),
        };
    }

    private async buildOpendataDocument(): Promise<IngridOpendataIndexDocument> {
        const common = await this.buildCommonFields();
        return {
            ...common,
            exports: { rdf: await this.getRdf() },
            opendata: await this.getOpendata(),
        };
    }

    protected getDocumentBuilders(): Partial<Record<DocumentKind, () => Promise<IngridMapperIndexDocument>>> {
        return {
            ingrid: () => this.buildIngridDocument(),
            opendata: () => this.buildOpendataDocument(),
        };
    }

    async createIndexDocument(): Promise<IngridMapperIndexDocument> {
        const kind = this.getDocumentKind();
        const build = this.getDocumentBuilders()[kind];
        if (!build) {
            throw new Error(`No document builder registered for kind "${kind}"`);
        }
        const result = await build();
        this.executeCustomCode(result);
        ProfileFactoryLoader.get().validateIndexDocument(result, this.getSchemaName());
        return result;
    }

    // undefined without any value (no field is required, unlike ingrid.document_type in getIngrid())
    async getOpendata(): Promise<IngridOpendataSpecific> {
        const opendata: IngridOpendataSpecific = {
            landing_page: this.getLandingPage(),
            legal_basis: this.getLegalBasis(),
            distributions: await this.getDistributions(),
            political_geocoding_level: this.getPoliticalGeocodingLevel(),
        };
        return Object.values(opendata).some(value => value != null) ? opendata : undefined;
    }

    getIngrid(): IngridSpecific {
        return {
            document_type: this.getDocumentType(),
            alternate_title: this.getAlternateTitle(),
            licenses: this.getLicenses(),
            parent_identifier: this.getParentIdentifier(),
            datasource_identifier: this.getDatasourceIdentifier(),
            spatial_representation: this.getSpatialRepresentation(),
            specific_usage: this.getSpecificUsage(),
            purpose: this.getPurpose(),
            conformance_result: this.getConformanceResult(),
            order_info: this.getOrderInfo(),
            data_quality: this.getDataQuality(),
            character_set: this.getCharacterSet(),
            character_set_ref_uri: this.getCharacterSet() ? this.codelistRef('510', this.transformToIgcDomainId(this.getCharacterSet(), '510')) : undefined,
            spatial_resolution_scale: this.getSpatialResolutionScale(),
            cross_references: this.getCrossReferences(),
            lineage: this.getLineage(),
            process_step_description: this.getProcessStepDescription(),
            symbol_catalogue: this.getSymbolCatalogue(),
            codelist_reference: this.getCodeListReference(),
            attribute_description: this.getAttributeDescription(),
            spatial: this.getIngridSpatial(),
            service: this.getService(),
            publication: this.getPublication(),
            project: this.getProject(),
            database_collection: this.getDatabaseCollection(),
            information_system: this.getInformationSystem(),
        };
    }

    getCrs(): string[] {
        return undefined;
    }

    getSpatialResolutionScale(): IngridSpecific['spatial_resolution_scale'] {
        return undefined;
    }

    // Undefined by default: a complete cross_references entry needs the uuid/name/document_type of
    // the *other*, coupled record (service<->dataset), which a single mapper invocation has no
    // access to. Only a service's own source XML declares the relationship (one direction, via
    // srv:operatesOn/srv:coupledResource, as bare UUIDs) - ingridCswMapper.getCrossReferences()
    // emits these uuid-only OUT entries for services. The bidirectional completion happens once
    // both sides are already-mapped documents, in IngridElasticsearchCatalog.resolveCoupling()
    // (server/app/profiles/ingrid/catalog/elasticsearch.catalog.ts).
    getCrossReferences(): IngridSpecific['cross_references'] {
        return undefined;
    }

    getLineage(): IngridSpecific['lineage'] {
        return undefined;
    }

    getProcessStepDescription(): string[] {
        return undefined;
    }

    getSymbolCatalogue(): IngridSpecific['symbol_catalogue'] {
        return undefined;
    }

    getCodeListReference(): IngridSpecific['codelist_reference'] {
        return undefined;
    }

    // TODO: no confirmed ISO source element found for this field yet
    getAttributeDescription(): string[] {
        return undefined;
    }

    getIngridSpatial(): IngridSpecific['spatial'] {
        return undefined;
    }

    getService(): IngridSpecific['service'] {
        return undefined;
    }

    getPublication(): IngridSpecific['publication'] {
        return undefined;
    }

    getProject(): IngridSpecific['project'] {
        return undefined;
    }

    getDatabaseCollection(): IngridSpecific['database_collection'] {
        return undefined;
    }

    getInformationSystem(): IngridSpecific['information_system'] {
        return undefined;
    }

    getDocumentType(): IngridDocumentType {
        return undefined;
    }

    getCharacterSet(): string {
        return undefined;
    }

    getSpatialRepresentation(): IngridSpatialRepresentation {
        return undefined;
    }

    getSpecificUsage(): string {
        return undefined
    }

    getOrderInfo(): string {
        return undefined
    }

    getPurpose(): string {
        return undefined
    }

    getDatasourceIdentifier(): string {
        return undefined
    }

    getParentIdentifier(): string {
        return undefined;
    }

    getReferences(): IndexReference[] {
        return undefined;
    }

    getLicenses(): IngridLicense[] {
        return undefined
    }

    getConformanceResult(): IngridConformanceResult[] {
        return undefined;
    }

    getDataQuality(): IngridDataQuality {
        return undefined;
    }

    getCustomEntries(): object {
        return {};
    }

    getTitle(): string {
        return this.baseMapper.getTitle();
    }

    getModifiedDate(): Date {
        return this.baseMapper.getModifiedDate();
    }

    // if the custom entries contain a "uuid", use it
    // otherwise, use the "generated" id, e.g. gmlId (WFS) or fileIdentifier (CSW)
    getGeneratedId(): string {
        return this.baseMapper.getGeneratedId();
    }

    getHarvestedData(): string {
        return this.baseMapper.getHarvestedData();
    }

    getHarvestingErrors() {
        return this.baseMapper.getHarvestingErrors();
    }

    shouldBeSkipped() {
        return this.baseMapper.shouldBeSkipped();
    }

    executeCustomCode(doc: any) {
        this.baseMapper.executeCustomCode(doc);
    }

    getTemporalGteStartDate() {
        return this.getT0();
    }

    getT0() {
        return undefined;
    }

    getDescription(): string {
        return undefined;
    }

    getAlternateTitle() {
        return undefined;
    }

    // the deprecated shape's `alternatetitle` field is an array (unlike the new shape's joined-string
    // `alternate_title`) - kept as its own stub/override rather than reusing getAlternateTitle(), since
    // that one is shared with the new shape and must stay a joined string for it.
    getAlternateTitleDeprecated(): string[] {
        return undefined;
    }

    async getDistributionsDeprecated(): Promise<Distribution[]> {
        return undefined;
    }

    getOrganisation() {
        let organisation = this.transformToIgcDomainId(this.baseMapper.settings.provider, "111");
        return organisation;
    }

    getSortUuid(): string {
        return crypto.createHash('sha1').update(this.getTitle(), 'binary').digest('hex');
    }

    // root-level language of the described dataset (as opposed to metadata.language, the language of the metadata record itself)
    getLanguage(): string {
        return undefined;
    }

    getMetadataLanguage(): string {
        return undefined;
    }

    async getContacts(): Promise<IndexContact[]> {
        return undefined;
    }

    getSpatials(): IndexSpatial[] {
        return undefined;
    }

    getTemporal(): IndexTemporal {
        return undefined;
    }

    getKeywords(): IndexKeyword[] {
        return undefined;
    }

    getIso(): string {
        return undefined;
    }

    async getRdf(): Promise<string> {
        return undefined;
    }

    getLandingPage(): string {
        return undefined;
    }

    getLegalBasis(): string {
        return undefined;
    }

    async getDistributions(): Promise<IngridOpendataDistribution[]> {
        return undefined;
    }

    getPoliticalGeocodingLevel(): string {
        return undefined;
    }

    // license of a base Distribution for opendata.distributions[].license; CKAN passes a License (@shared, `title`)
    // although the Distribution type declares `name`, hence both
    protected getDistributionLicense(license: Distribution['license'] & { title?: string }): IngridOpendataDistribution['license'] {
        if (!license) return undefined;
        const result = {
            name: license.name ?? license.title,
            url: license.url,
            attribution_by_text: license.attribution_by_text,
        };
        return Object.values(result).some(value => value != null) ? result : undefined;
    }

    getIDF(): string {
        return undefined;
    };

    getCapabilitiesURL(): string[] {
        return undefined;
    }

    // 'ingrid-deprecated' (the pre-migration IGC/t0xx-column-style shape) field getters, stubbed here
    // so buildIngridDeprecatedDocument() below can call them polymorphically - mirrors exactly how the
    // pre-migration base class (commit e442e84b) stubbed this same set. Overridden today by
    // ingridCswMapper (the full set, via ISO 19139 XPath) and ingridWfsMapper (getSpatial/getIDF/
    // getX1-getY2/getAdditionalHtml only - the rest stay undefined for WFS, same as before the migration).
    getT1() {
        return undefined;
    }

    getT2() {
        return undefined;
    }

    getT01_object() {
        return {
            obj_id: this.getGeneratedId(),
            org_obj_id: this.getGeneratedId()
        };
    }

    getAddress() {
        return undefined;
    }

    getLocation() {
        return undefined;
    }

    getX1() {
        return undefined;
    }

    getX2() {
        return undefined;
    }

    getY1() {
        return undefined;
    }

    getY2() {
        return undefined;
    }

    getSpatial() {
        return undefined;
    }

    getAdditionalHtml() {
        return undefined;
    }

    getT04Search() {
        return undefined;
    }

    getT0110_avail_format() {
        return undefined;
    }

    getT011_obj_geo() {
        return undefined;
    }

    getT011_obj_geo_keyc() {
        return undefined;
    }

    getT011_obj_geo_symc() {
        return undefined;
    }

    getT011_obj_geo_scale() {
        return undefined;
    }

    getT011_obj_geo_spatial_rep() {
        return undefined;
    }

    getT011_obj_geo_vector() {
        return undefined;
    }

    getT011_obj_geo_supplinfo() {
        return undefined;
    }

    getT011_obj_serv() {
        return undefined;
    }

    getT011_obj_serv_version() {
        return undefined;
    }

    getT011_obj_serv_op_connpoint() {
        return undefined;
    }

    getT011_obj_serv_op_depends() {
        return undefined;
    }

    getT011_obj_serv_op_para() {
        return undefined;
    }

    getT011_obj_serv_operation() {
        return undefined;
    }

    getT011_obj_serv_op_platform() {
        return undefined;
    }

    getT011_obj_topic_cat() {
        return undefined;
    }

    getT012_obj_adr() {
        return undefined;
    }

    getT0113_dataset_reference() {
        return undefined;
    }

    getT017_url_ref() {
        return undefined;
    }

    getT021_communication() {
        return undefined;
    }

    getObjectUse() {
        return undefined;
    }

    getObjectUseConstraint() {
        return undefined;
    }

    getObjectUseConstraintDeprecated() {
        return undefined;
    }

    getObjectAccess() {
        return undefined;
    }

    isHvd(): boolean {
        return undefined;
    }

    getSpatialSystem() {
        return undefined;
    }

    getHierarchyLevel() {
        return undefined;
    }

    // the pre-migration ("IGC"/t0xx-column-style) document shape. Mirrors the old base-class
    // createIndexDocument() (commit e442e84b) as closely as possible: same field layout, same
    // two-phase content/idf assignment at the end (so idf isn't included in content), reusing what's
    // still alive elsewhere in this class (getHierarchyLevel, getAlternateTitle, getSortUuid) and
    // inlining what was removed since (getIngridMetadata, getMetaMetadata, getDataSourceName - all
    // trivial passthroughs of ImporterSettings/getModifiedDate()).
    protected async buildIngridDeprecatedDocument(): Promise<IngridDeprecatedIndexDocument> {
        const settings = this.baseMapper.settings;
        let result: IngridDeprecatedIndexDocument = {
            // put custom entries first, so they can potentially get overwritten with more specific getters below
            ...this.getCustomEntries(),
            iPlugId: settings.iPlugId,
            partner: settings.partner?.split(',').map(p => p.trim()),
            provider: settings.provider?.split(',').map(p => p.trim()),
            organisation: this.transformToIgcDomainId(settings.provider, "111"),
            datatype: settings.datatype?.split(',').map(p => p.trim()) ?? ["default"],
            dataSourceName: settings.dataSourceName,
            boost: settings.boost,
            // TODO change to boolean when IGE maps correctly
            isfolder: "false",
            metadata: {
                created: null, // TODO
                modified: this.getModifiedDate(),
            },
            uuid: this.getGeneratedId(),
            collection: {
                name: settings.dataSourceName,
            },
            extras: {
                hierarchy_level: this.getHierarchyLevel(),
                metadata: {
                    harvested: this.baseMapper.getHarvestingDate(),
                    harvesting_errors: null, // get errors after all operations been done
                    issued: null,
                    is_valid: null, // check validity before persisting to ES
                    modified: null,
                    source: this.baseMapper.getMetadataSource(),
                    merged_from: []
                }
            },
            // getDistributions() was retyped for the new opendata shape (IngridOpendataDistribution,
            // incompatible with the old Distribution type here) - use getDistributionsDeprecated()
            // instead, which format-specific subclasses override to match their own old behavior.
            distributions: await this.getDistributionsDeprecated(),
            t0: this.getT0(),
            t1: this.getT1(),
            t01_object: this.getT01_object(),
            t2: this.getT2(),
            hierarchylevel: this.getHierarchyLevel(),
            alternatetitle: this.getAlternateTitleDeprecated(),
            t02_address: this.getAddress(),
            title: this.getTitle(),
            summary: this.getDescription(),
            location: this.getLocation(),
            x1: this.getX1(),
            x2: this.getX2(),
            y1: this.getY1(),
            y2: this.getY2(),
            spatial: {
                geometries: this.getSpatial()
            },
            modified: this.getModifiedDate(),
            capabilities_url: this.getCapabilitiesURL(),
            additional_html_1: this.getAdditionalHtml(),
            t04_search: this.getT04Search(),
            t0110_avail_format: this.getT0110_avail_format(),
            t011_obj_geo: this.getT011_obj_geo(),
            t011_obj_geo_keyc: this.getT011_obj_geo_keyc(),
            t011_obj_geo_symc: this.getT011_obj_geo_symc(),
            t011_obj_geo_scale: this.getT011_obj_geo_scale(),
            t011_obj_geo_spatial_rep: this.getT011_obj_geo_spatial_rep(),
            t011_obj_geo_vector: this.getT011_obj_geo_vector(),
            t011_obj_geo_supplinfo: this.getT011_obj_geo_supplinfo(),
            t011_obj_serv: this.getT011_obj_serv(),
            t011_obj_serv_version: this.getT011_obj_serv_version(),
            t011_obj_serv_op_connpoint: this.getT011_obj_serv_op_connpoint(),
            t011_obj_serv_op_depends: this.getT011_obj_serv_op_depends(),
            t011_obj_serv_op_para: this.getT011_obj_serv_op_para(),
            t011_obj_serv_operation: this.getT011_obj_serv_operation(),
            t011_obj_serv_op_platform: this.getT011_obj_serv_op_platform(),
            t011_obj_topic_cat: this.getT011_obj_topic_cat(),
            t012_obj_adr: this.getT012_obj_adr(),
            t0113_dataset_reference: this.getT0113_dataset_reference(),
            t017_url_ref: this.getT017_url_ref(),
            t021_communication: this.getT021_communication(),
            object_use: this.getObjectUse(),
            object_use_constraint: this.getObjectUseConstraintDeprecated(),
            object_access: this.getObjectAccess(),
            is_hvd: this.isHvd(),
            spatial_system: this.getSpatialSystem(),
            sort_hash: this.getSortUuid(),
            content: null, // assigned after
            idf: null // assigned after
        };
        result.content = this.getContent(result);
        // add "idf" at the end, so it does not get included in the "content" array
        result.idf = this.getIDF();
        return result;
    }

    private static readonly CONTENT_EXCLUDED_KEYS = new Set(['role', 'isfolder', 'boost']);

    // generic recursive flattener used to populate the deprecated shapes' "content" field (a flat
    // array of every primitive value in the document, used for full-text search in the old index
    // format). Excludes a few keys that aren't meaningful full-text content, and only pulls the
    // `.term` out of keyword entries (not the whole {id, term, source} object).
    protected getContent(resultObj: any): string[] {
        const values = [];
        const traverse = (obj: any, key?: string) => {
            if (obj == null || ingridMapper.CONTENT_EXCLUDED_KEYS.has(key)) {
                return;
            }
            if (typeof obj !== 'object') {
                values.push(obj);
                return;
            }
            // keywords are {id, term, source} objects; only the term is actual full-text content
            if (key === 'keywords' && Array.isArray(obj)) {
                obj.forEach(keyword => traverse(keyword?.term));
                return;
            }
            Object.entries(obj).forEach(([k, v]) => traverse(v, k));
        };
        traverse(resultObj);
        return values;
    }

    protected hasValue(val) {
        if (typeof val == "undefined") {
            return false;
        } else if (val == null) {
            return false;
        } else if (typeof val == "string" && val == "") {
            return false;
        } else if (typeof val == "object" && Object.keys(val).length === 0) {
            return false;
        } else {
            return true;
        }
    }

    protected formatDate(date: Date){
        if (!date) {
            return null;
        }
        return date.getFullYear()
            +(date.getMonth()+1).toString().padStart(2, "0")
            +date.getDate().toString().padStart(2, "0")
            +date.getHours().toString().padStart(2, "0")
            +date.getMinutes().toString().padStart(2, "0")
            +date.getSeconds().toString().padStart(2, "0")
            +date.getMilliseconds().toString().padStart(3, "0").substring(0,3);
    }

    // URI of a codelist entry in the InGrid codelist repository, as IGE's IngridModelTransformer.codelistRef();
    // undefined without a resolvable key (transformToIgcDomainId() returns undefined, some callers use "-1")
    protected codelistRef(codelistId: string, key: string | null | undefined): string | undefined {
        return key && key !== '-1' ? `/codelist/${codelistId}/${key}` : undefined;
    }

    protected transformToIgcDomainId(value, codelist) {
        var id = CodelistRepository.getInstance().getId(codelist, value)
        return id
    }

    protected transformGeneric(value, map, defaultValue){
        return map[value] ?? defaultValue;
    }

}
