/**
 * `cms.*` — kontrak R1a `20` §5 (FR-130, FR-132, SCR-031).
 *
 * Router admin. Permission, validasi, dan RLS ada di `@solva/domain` (`cms/content.ts`).
 */
import {
  archiveContent,
  getContent,
  getSeoSettings,
  listContent,
  listContentMedia,
  publishContent,
  saveContent,
  saveSeoSettings,
} from '@solva/domain';
import type { DomainCall, RequestContext } from '@solva/domain';
import { mediaPreviewUrl } from '../media-url.js';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';

type Ctx = ServerContext & { request: RequestContext };

function call(ctx: Ctx): DomainCall {
  return { pool: ctx.deps.appPool, ctx: ctx.request };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const input = objectInput<any>();

export const cmsRouter = router({
  content: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listContent(call(ctx), i)),
    get: companyProcedure.input(input).query(({ ctx, input: i }) => getContent(call(ctx), i)),
    save: companyProcedure.input(input).mutation(({ ctx, input: i }) => saveContent(call(ctx), i)),
    publish: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => publishContent(call(ctx), i)),
    archive: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => archiveContent(call(ctx), i)),
  }),
  seo: router({
    get: companyProcedure.input(input).query(({ ctx, input: i }) => getSeoSettings(call(ctx), i)),
    save: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => saveSeoSettings(call(ctx), i)),
  }),
  media: router({
    list: companyProcedure.query(async ({ ctx }) =>
      (await listContentMedia(call(ctx))).map(({ previewKey, ...image }) => ({
        ...image,
        previewUrl: mediaPreviewUrl(previewKey),
      })),
    ),
  }),
});
