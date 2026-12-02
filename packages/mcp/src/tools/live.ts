import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { parseChordPro } from '../../../../src/core/chordpro';
import type { AppBridge, AppState } from '../deps';
import { printToPdf } from '../pdf/chrome';
import { outputPathFor } from '../pdf/render';
import { renderUrl } from '../pdf/url';

export interface LiveToolOptions {
  appUrl: string;
  outDir: string;
}

const settingsShape = {
  fontId: z.string(),
  textPt: z.number(),
  columns: z.union([z.literal('auto'), z.literal(1), z.literal(2)]),
  marginsMm: z.number(),
  transpose: z.number(),
  textColor: z.string(),
  chordColor: z.string(),
  commentColor: z.string()
};

const settingsPatch = {
  fontId: z.string().optional(),
  textPt: z.number().optional(),
  columns: z.union([z.literal('auto'), z.literal(1), z.literal(2)]).optional(),
  marginsMm: z.number().optional(),
  transpose: z.number().int().optional(),
  textColor: z.string().optional(),
  chordColor: z.string().optional(),
  commentColor: z.string().optional()
};

const songStateShape = {
  id: z.string(),
  title: z.string(),
  source: z.string(),
  settings: z.object(settingsShape),
  revision: z.string()
};

const songOutput = {
  ...songStateShape,
  document: z.unknown().optional()
};

const listOutput = {
  songs: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      updatedAt: z.number()
    })
  )
};

const pdfOutput = {
  path: z.string(),
  bytes: z.number()
};

function revisionOf(state: Pick<AppState, 'source' | 'settings'>): string {
  return createHash('sha256')
    .update(state.source)
    .update('\0')
    .update(JSON.stringify(state.settings))
    .digest('hex')
    .slice(0, 16);
}

function statePayload(state: AppState): Record<string, unknown> {
  return { ...state, revision: revisionOf(state) };
}

function success(payload: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

export function registerLiveTools(
  server: McpServer,
  bridge: AppBridge,
  options: LiveToolOptions
): void {
  server.registerTool(
    'get_song',
    {
      title: 'Get current song',
      description:
        'Returns the song open in the Spartito web app: source, title, settings and a revision. Set includeDocument to also get the parsed ChordPro document.',
      inputSchema: {
        includeDocument: z
          .boolean()
          .optional()
          .describe('Include the parsed song document in the response')
      },
      outputSchema: songOutput,
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ includeDocument }) => {
      try {
        const state = bridge.getState();
        const payload = statePayload(state);
        if (includeDocument) payload.document = parseChordPro(state.source);
        return success(payload);
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    'update_song',
    {
      title: 'Update the current song',
      description:
        'Updates the source and/or layout settings of the song open in the Spartito web app. Pass expectedRevision from get_song to avoid overwriting newer edits.',
      inputSchema: {
        source: z.string().optional().describe('Full ChordPro source to load in the editor'),
        settings: z
          .object(settingsPatch)
          .optional()
          .describe('Layout settings to change; omitted fields stay as they are'),
        expectedRevision: z
          .string()
          .optional()
          .describe('Revision returned by get_song; reject the update when it no longer matches')
      },
      outputSchema: songOutput,
      annotations: { destructiveHint: true, openWorldHint: false }
    },
    async ({ source, settings, expectedRevision }) => {
      try {
        const current = bridge.getState();
        const currentRevision = revisionOf(current);
        if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
          return errorResult(
            `Revision mismatch: current revision is ${currentRevision}. Read the song again and retry.`
          );
        }
        if (source === undefined && settings === undefined) {
          return success(statePayload(current));
        }
        const updated = await bridge.updateSong({ source, settings });
        return success(statePayload(updated));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    'list_songs',
    {
      title: 'List songs',
      description: 'Lists the songs in the Spartito library with their id, title and update time.',
      inputSchema: {},
      outputSchema: listOutput,
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () => {
      try {
        return success({ songs: await bridge.listSongs() });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    'open_song',
    {
      title: 'Open a song',
      description:
        'Opens a song from the Spartito library in the web app and returns its source, settings and revision.',
      inputSchema: { id: z.string().describe('Song id from list_songs') },
      outputSchema: songOutput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ id }) => {
      try {
        return success(statePayload(await bridge.openSong(id)));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    'export_pdf',
    {
      title: 'Export the song as PDF',
      description:
        'Renders the current song with headless Chrome and writes an A4 PDF (default: out/<song>.pdf).',
      inputSchema: { path: z.string().optional().describe('Optional output file path') },
      outputSchema: pdfOutput,
      annotations: { destructiveHint: false, openWorldHint: false }
    },
    async ({ path: overridePath }) => {
      try {
        const state = bridge.getState();
        const outPath = outputPathFor(options.outDir, state.source, overridePath);
        const url = renderUrl(options.appUrl, state);
        const result = await printToPdf(url, outPath);
        return success({ path: outPath, bytes: result.bytes });
      } catch (error) {
        return errorResult(error);
      }
    }
  );
}
