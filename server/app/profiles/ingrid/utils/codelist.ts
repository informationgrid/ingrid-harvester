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

export type CodelistEntryData = {
    id: string,
    data: string,
    localizations: Record<string, string>,
};

export type CodelistEntry = {
    id: string,
    value: string,
    data: string,
};

export class Codelist {
    constructor(
        public readonly id: string,
        public readonly entries: CodelistEntryData[],
        public readonly indexKey: string = 'id',
        public readonly valueKey: string = 'iso',
    ) {}

    getId(value: string): string {
        const entry = this.entries.find(entry => entry.localizations[this.valueKey] === value);
        return entry ? this.getEntryId(entry) : undefined;
    }

    getById(id: string, language?: string): CodelistEntry {
        const entry = this.entries.find(entry => this.getEntryId(entry) === id);
        if (!entry) {
            return undefined;
        }

        const value = entry.localizations[language ?? this.valueKey];
        if (language !== undefined && value === undefined) {
            return undefined;
        }

        return { id, value: value, data: entry.data };
    }

    // for codelists without an ISO value (e.g. 6010): match the url in <data> first, then a text
    // against the localizations or the de/en texts in <data>
    getIdByUrlOrText(url?: string, text?: string): string | undefined {
        const parseData = (data: string) => {
            try {
                return data ? JSON.parse(data) : {};
            }
            catch {
                return {};
            }
        };
        const byUrl = url ? this.entries.find(entry => parseData(entry.data).url === url) : undefined;
        if (byUrl) {
            return this.getEntryId(byUrl);
        }
        const byText = text ? this.entries.find(entry => {
            const data = parseData(entry.data);
            return [data.de, data.en, ...Object.values(entry.localizations ?? {})].includes(text);
        }) : undefined;
        return byText ? this.getEntryId(byText) : undefined;
    }

    getByData(data: string): CodelistEntry {
        if (!data) {
            return undefined;
        }

        const entry = this.entries.find(entry => entry.data === data);
        return entry ? this.toCodelistEntry(entry) : undefined;
    }

    getEntries(): CodelistEntry[] {
        return this.entries.map(entry => this.toCodelistEntry(entry));
    }

    private getEntryId(entry: CodelistEntryData): string {
        return this.indexKey === 'id' ? entry.id : entry.localizations[this.indexKey];
    }

    private toCodelistEntry(entry: CodelistEntryData): CodelistEntry {
        return {
            id: this.getEntryId(entry),
            value: entry.localizations[this.valueKey],
            data: entry.data,
        };
    }
}
