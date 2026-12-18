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

import { Controller, Get, PathParams, UseAuth } from '@tsed/common';
import { Returns, Summary } from '@tsed/schema';
import * as fs from 'fs';
import * as yaml from 'js-yaml';
import { marked } from 'marked';
import * as path from 'path';
import { KeycloakAuth } from '../decorators/KeycloakAuthOptions.js';
import { AuthMiddleware } from '../middlewares/auth/AuthMiddleware.js';
import { ProfileFactoryLoader } from '../profiles/profile.factory.loader.js';
const BASE_HELP_DIR = path.join(import.meta.dirname, "../contextHelp");

interface ContextHelpResult {
    id?: string,
    title?: string,
    profile?: string,
    htmlContent: string;
}

@Controller("/api/help")
@UseAuth(AuthMiddleware)
@KeycloakAuth({role: ["admin", "editor", "viewer"]})
export class ContextHelpCtrl {

    @Get("/:locale/:contextHelpId")
    @Summary("Get context help")
    @Returns(200, String)
    async getHelp(
        @PathParams("locale") locale: string,
        @PathParams("contextHelpId") contextHelpId: string
    ): Promise<ContextHelpResult> {
        const profile = ProfileFactoryLoader.get().getProfileName();
        const pathsToTry = [
            path.join(BASE_HELP_DIR, locale, profile, `${contextHelpId}.md`),
            path.join(BASE_HELP_DIR, locale, "ingrid", `${contextHelpId}.md`) // fallback
        ];

        function extractFrontmatter(markdown: string): { data: Record<string, string>; content: string } {
            const match = markdown.match(/^---[\r\n]+([\s\S]*?)---[\r\n]*/);
            if (!match) {
                return { data: {}, content: markdown };
            }
            const data = yaml.load(match[1]) as Record<string, string> || {};
            const content = markdown.slice(match[0].length);
            return { data, content };
        }

        function renderMarkdownFile(content: string): string {
            try {
                return marked(content, { async: false });
            } catch (e) {
                console.error("Failed to parse markdown", e);
                return "<p>Error rendering help content</p>";
            }
        }

        for (const filePath of pathsToTry) {
            if(fs.existsSync(filePath)) {
                const markdownContent = fs.readFileSync(filePath, { encoding: 'utf8', flag: 'r' });
                const { data, content } = extractFrontmatter(markdownContent);
                const htmlContent = renderMarkdownFile(content);
                return {
                    title: data.title,
                    id: data.id,
                    profile: data.profile,
                    htmlContent: htmlContent
                };
            }
        }

        throw new Error("Help file not found");
    }
}
