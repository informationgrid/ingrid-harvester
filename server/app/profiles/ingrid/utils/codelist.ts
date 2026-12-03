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
