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

import type { CatalogSettings, CswCatalogSettings, DirectusCatalogSettings, ElasticsearchCatalogSettings, IndexMappingOption, PiveauCatalogSettings } from '@shared/catalog.js';
import log4js from 'log4js';
import { Catalog, type CatalogColumnType, type CatalogOperation } from '../../catalog/catalog.factory.js';
import type { CkanMapper } from '../../importer/ckan/ckan.mapper.js';
import type { CkanSettings } from '../../importer/ckan/ckan.settings.js';
import type { CswMapper } from '../../importer/csw/csw.mapper.js';
import type { CswSettings } from '../../importer/csw/csw.settings.js';
import type { DcatapMapper } from '../../importer/dcatap/dcatap.mapper.js';
import type { DcatapSettings } from "../../importer/dcatap/dcatap.settings.js";
import type { DcatapdeMapper } from '../../importer/dcatapde/dcatapde.mapper.js';
import type { DcatapdeSettings } from "../../importer/dcatapde/dcatapde.settings.js";
import type { GenesisMapper } from "../../importer/genesis/genesis.mapper.js";
import type { GenesisSettings } from "../../importer/genesis/genesis.settings.js";
import type { Importer } from '../../importer/importer.js';
import type { ImporterType } from '../../importer/importer.settings.js';
import type { WfsMapper } from '../../importer/wfs/wfs.mapper.js';
import type { WfsSettings } from '../../importer/wfs/wfs.settings.js';
import { WfsProfile } from '../../importer/wfs/wfs.settings.js';
import type { DocumentFactory } from '../../model/index.document.factory.js';
import type { Summary } from '../../model/summary.js';
import type { ElasticQueries as AbstractElasticQueries } from '../../persistence/elastic.queries.js';
import { CatalogService } from '../../services/catalog/CatalogService.js';
import { ProfileFactory } from '../profile.factory.js';
import { ingridCkanMapper } from './mapper/ingrid.ckan.mapper.js';
import { ingridCswMapper } from './mapper/ingrid.csw.mapper.js';
import { ingridDcatapMapper } from "./mapper/ingrid.dcatap.mapper.js";
import { ingridDcatapdeMapper } from "./mapper/ingrid.dcatapde.mapper.js";
import { ingridGenesisMapper } from "./mapper/ingrid.genesis.mapper.js";
import type { ingridMapperType } from './mapper/ingrid.mapper.js';
import type { IngridIndexDocument } from './model/index.document.js';
import type { IngridDeprecatedIndexDocument } from './model/index.document.deprecated.js';
import type { IngridOpendataIndexDocument } from './model/opendataindex.document.js';
import type { IngridOpendataDeprecatedIndexDocument } from './model/opendataindex.document.deprecated.js';
import { ingridWfsMapper } from './mapper/ingrid.wfs.mapper.js';
import { PegelonlineWfsMapper } from './mapper/wfs/pegelonline.wfs.mapper.js';
import { ZdmWfsMapper } from './mapper/wfs/zdm.wfs.mapper.js';
import { ElasticQueries } from './persistence/elastic.queries.js';

const log = log4js.getLogger(import.meta.filename);

export type ingridSettings = CswSettings | WfsSettings | DcatapSettings | DcatapdeSettings | GenesisSettings;

export class ingridFactory extends ProfileFactory<ingridSettings, IngridIndexDocument | IngridOpendataIndexDocument | IngridDeprecatedIndexDocument | IngridOpendataDeprecatedIndexDocument> {

    protected getSupportedTypeNames(): ImporterType[] {
        return ["CSW", "CKAN", "DCATAP", "DCATAPDE", "WFS", "GENESIS"];
    }

    // values written by configs before the new index format (and their default when unset) -> the deprecated mapping files
    private static readonly DEPRECATED_MAPPING_FILES: Record<string, string> = {
        'default-mapping':  'default-mapping.deprecated',
        'opendata-mapping': 'opendata-mapping.deprecated',
    };

    // the new index format is never implicit: it has to be selected explicitly as 'index-mapping'.
    // 'index-mapping' has no schemaName: the live kind (ingrid / opendata) depends on the mapper
    override getAvailableIndexMappings(): IndexMappingOption[] {
        return [
            { label: 'InGrid',              value: 'default-mapping',  schemaName: 'ingrid-deprecated'   },
            { label: 'OpenData',            value: 'opendata-mapping', schemaName: 'opendata-deprecated' },
            { label: 'Indexformat Preview', value: 'index-mapping' },
        ];
    }

    override getIndexMappings(mappingName?: string): any {
        const name = mappingName ?? 'default-mapping';
        return super.getIndexMappings(ingridFactory.DEPRECATED_MAPPING_FILES[name] ?? name);
    }

    getElasticQueries(): AbstractElasticQueries {
        return ElasticQueries.getInstance();
    }

    // TODO solve this more elegantly than using dynamic imports - maybe using a registry?
    async getImporter(settings: ingridSettings): Promise<Importer<ingridSettings>> {
        let importer: Importer<ingridSettings>;
        switch (settings.type) {
            case 'CSW':
                const { CswImporter } = await import('../../importer/csw/csw.importer.js');
                importer = new CswImporter(settings as CswSettings);
                break;
            case 'CKAN':
                const { CkanImporter } = await import('../../importer/ckan/ckan.importer.js');
                importer = new CkanImporter(settings as CkanSettings);
                break;
            case 'DCATAP':
                const { DcatapImporter } = await import('../../importer/dcatap/dcatap.importer.js');
                importer = new DcatapImporter(settings as DcatapSettings);
                break;
            case 'DCATAPDE':
                const { DcatapdeImporter } = await import('../../importer/dcatapde/dcatapde.importer.js');
                importer = new DcatapdeImporter(settings as DcatapdeSettings);
                break;
            case 'WFS':
                const { WfsImporter } = await import('../../importer/wfs/wfs.importer.js');
                importer = new WfsImporter(settings as WfsSettings);
                break;
            case 'GENESIS':
                const { GenesisImporter } = await import('../../importer/genesis/genesis.importer.js');
                importer = new GenesisImporter(settings as GenesisSettings);
                break;
            default: {
                log.error('Importer not found: ' + settings.type);
            }
        }
        if (importer) {
            await importer.database.init();
        }
        return importer;
    }

    getDocumentFactory(mapper: ingridMapperType): DocumentFactory<IngridIndexDocument | IngridOpendataIndexDocument | IngridDeprecatedIndexDocument | IngridOpendataDeprecatedIndexDocument> {
        switch (mapper.constructor.name) {
            case 'CswMapper': return new ingridCswMapper(mapper as CswMapper);
            case 'CkanMapper': return new ingridCkanMapper(mapper as CkanMapper);
            case 'DcatapMapper': return new ingridDcatapMapper(mapper as DcatapMapper);
            case 'DcatapdeMapper': return new ingridDcatapdeMapper(mapper as DcatapdeMapper);
            case 'WfsMapper': {
                let wfsProfile = (mapper as WfsMapper).settings.wfsProfile;
                switch (wfsProfile) {
                    case WfsProfile.pegelonline: return new PegelonlineWfsMapper(mapper as WfsMapper);
                    case WfsProfile.zdm: return new ZdmWfsMapper(mapper as WfsMapper);
                    default: return new ingridWfsMapper(mapper as WfsMapper);
                }
            }
            case 'GenesisMapper': return new ingridGenesisMapper(mapper as GenesisMapper);
            default:
                throw new Error(`No mapper "${mapper.constructor.name}" registered`);
        }
    }

    async getCatalog(catalogId: number, summary: Summary): Promise<Catalog<CatalogColumnType, CatalogSettings, CatalogOperation>> {
        const catalogSettings = CatalogService.getCatalogSettings(catalogId);
        switch (catalogSettings?.type) {
            case 'elasticsearch':
                const { IngridElasticsearchCatalog } = await import('./catalog/elasticsearch.catalog.js');
                return new IngridElasticsearchCatalog(catalogSettings as ElasticsearchCatalogSettings, summary);
            case 'csw':
                const { IngridCswCatalog } = await import('./catalog/csw.catalog.js');
                return new IngridCswCatalog(catalogSettings as CswCatalogSettings, summary);
            case 'directus':
                const { IngridDirectusCatalog } = await import('./catalog/directus.catalog.js');
                return new IngridDirectusCatalog(catalogSettings as DirectusCatalogSettings, summary);
            case 'piveau':
                const { PiveauCatalog } = await import('../../catalog/piveau/piveau.catalog.js');
                return new PiveauCatalog(catalogSettings as PiveauCatalogSettings, summary);
            default:
                log.error(`Catalog type not found: ${catalogSettings.type}`);
        }
        return null;
    }

    getProfileName(): string {
        return 'ingrid';
    }
}
