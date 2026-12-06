const test = require("node:test");
const assert = require("node:assert/strict");

const {
  ContentSchema,
  PagedItemListSchema,
  ChapterSchema,
  ProgressUpdateSchema,
  CurrentReadingStateSchema,
  ContentProgressDataSchema,
  UpdateItemSchema,
  RedrawSchema,
  ItemPageSectionSchema,
  wrapDelegateWithValidation,
  DelegateValidationError,
} = require("../dist/validate");

test("ItemPageSectionSchema accepts every modern page section style", () => {
  for (let style = 11; style <= 19; style += 1) {
    const parsed = ItemPageSectionSchema.parse({
      id: `section-${style}`,
      title: `Section ${style}`,
      style,
      items: [{ id: `item-${style}`, title: `Item ${style}`, rating: 0 }],
    });

    assert.equal(parsed.style, style);
  }
});

test("ContentSchema accepts valid content payload", () => {
  const parsed = ContentSchema.parse({
    title: "Solo Leveling",
    coverImage: "https://cdn.example.com/cover.jpg",
    rating: 0,
    additionalDetails: {
      Year: "2024",
    },
  });

  assert.equal(parsed.title, "Solo Leveling");
  assert.equal(parsed.rating, 0);
  assert.equal(parsed.additionalDetails.Year, "2024");
});

test("PagedItemListSchema rejects invalid list payload", () => {
  assert.throws(() => {
    PagedItemListSchema.parse({
      items: [{ id: "", title: "", rating: 3 }],
    });
  });
});

test("wrapDelegateWithValidation validates async delegate results", async () => {
  const delegate = wrapDelegateWithValidation(
    {
      async getItemList() {
        return {
          items: [{ id: "id-1", title: "Title 1", rating: 3 }],
          isLastPage: true,
        };
      },
    },
    "unit-test",
  );

  const result = await delegate.getItemList();
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, "id-1");
});

test("wrapDelegateWithValidation throws DelegateValidationError for bad payload", async () => {
  const delegate = wrapDelegateWithValidation(
    {
      async getContent() {
        return {
          title: "Broken Content",
          coverImage: "not-a-url",
          rating: 0,
        };
      },
    },
    "unit-test",
  );

  await assert.rejects(async () => {
    await delegate.getContent();
  }, DelegateValidationError);
});

test("wrapDelegateWithValidation validates willRequestImage results", async () => {
  const delegate = wrapDelegateWithValidation(
    {
      async willRequestImage(request) {
        return {
          ...request,
          headers: {
            ...request.headers,
            Referer: "https://mangadex.org/",
          },
        };
      },
    },
    "unit-test",
  );

  const result = await delegate.willRequestImage({
    url: "https://uploads.mangadex.org/data/hash/page.jpg",
  });

  assert.equal(result.url, "https://uploads.mangadex.org/data/hash/page.jpg");
  assert.equal(result.headers.Referer, "https://mangadex.org/");
});

test("wrapDelegateWithValidation validates redrawImage null results", async () => {
  const delegate = wrapDelegateWithValidation(
    {
      async redrawImage() {
        return null;
      },
    },
    "unit-test",
  );

  const result = await delegate.redrawImage({
    url: "https://cdn.example.com/page.jpg#desckey=key&cols=4",
    size: { width: 800, height: 1200 },
  });

  assert.equal(result, null);
});

test("wrapDelegateWithValidation validates redrawImage command results", async () => {
  const delegate = wrapDelegateWithValidation(
    {
      async redrawImage(request) {
        return {
          size: request.size,
          commands: [
            {
              source: {
                origin: { x: 0, y: 0 },
                size: { width: 200, height: 300 },
              },
              destination: {
                origin: { x: 200, y: 0 },
                size: { width: 200, height: 300 },
              },
            },
          ],
        };
      },
    },
    "unit-test",
  );

  const result = await delegate.redrawImage({
    url: "https://cdn.example.com/page.jpg#desckey=key&cols=4",
    size: { width: 800, height: 1200 },
  });

  assert.equal(result.size.width, 800);
  assert.equal(result.commands.length, 1);
  assert.equal(result.commands[0].destination.origin.x, 200);
});

test("RedrawSchema rejects malformed redraw commands", () => {
  assert.throws(() => {
    RedrawSchema.parse({
      size: { width: 800, height: 1200 },
      commands: [],
    });
  });

  assert.throws(() => {
    RedrawSchema.parse({
      size: { width: 800, height: 1200 },
      commands: [
        {
          source: {
            origin: { x: -1, y: 0 },
            size: { width: 200, height: 300 },
          },
          destination: {
            origin: { x: 0, y: 0 },
            size: { width: 200, height: 300 },
          },
        },
      ],
    });
  });
});

test("ChapterSchema accepts chapter 0 and unknown -1, rejects below -1", () => {
  const chapterZero = ChapterSchema.parse({
    id: "chapter-0",
    index: 0,
    number: 0,
    title: "Chapter 0",
  });
  assert.equal(chapterZero.number, 0);

  const unknownChapter = ChapterSchema.parse({
    id: "chapter-unknown",
    index: 0,
    number: -1,
    title: "Special",
  });
  assert.equal(unknownChapter.number, -1);

  assert.throws(() => {
    ChapterSchema.parse({
      id: "chapter-negative",
      index: 0,
      number: -2,
      title: "Legacy Sentinel",
    });
  });
});

test("ChapterSchema accepts new SourceChapter fields", () => {
  const parsed = ChapterSchema.parse({
    id: "chapter-5",
    index: 4,
    number: 5,
    volume: 1,
    isSpecial: true,
    language: "en",
    title: "Batman Annual #5",
    webUrl: "https://readcomicsonline.ru/comic/batman/annual-5",
    coverImage: "https://cdn.example.com/batman-annual-5.jpg",
    data: { source: "readcomicsonline" },
    providers: [
      {
        id: "rco",
        name: "ReadComicsOnline",
        links: [{ title: "Website", url: "https://readcomicsonline.ru" }],
      },
    ],
    isLocked: false,
  });

  assert.equal(parsed.isSpecial, true);
  assert.equal(parsed.providers[0].id, "rco");
  assert.equal(parsed.isLocked, false);
});

test("ChapterSchema rejects non-UInt32 indexes", () => {
  assert.throws(() => {
    ChapterSchema.parse({
      id: "chapter-neg",
      index: -1,
      number: 1,
    });
  });

  assert.throws(() => {
    ChapterSchema.parse({
      id: "chapter-float",
      index: 1.5,
      number: 1,
    });
  });
});

test("UpdateItemSchema accepts chapter 0 and rejects negative chapter entries", () => {
  assert.throws(() => {
    UpdateItemSchema.parse({
      id: "content-1",
      count: 1,
      chapters: [-1],
    });
  });

  const parsed = UpdateItemSchema.parse({
    id: "content-1",
    count: 2,
    chapters: [0, 2],
  });
  assert.deepEqual(parsed.chapters, [0, 2]);
});

test("Progress schemas accept 0 and reject -1", () => {
  const update = ProgressUpdateSchema.parse({ chapter: 0 });
  assert.equal(update.chapter, 0);

  assert.throws(() => {
    ProgressUpdateSchema.parse({ chapter: -1 });
  });

  const readingState = CurrentReadingStateSchema.parse({
    number: 0,
    page: 1,
    progress: 0.5,
    readDate: new Date("2026-01-01T00:00:00.000Z"),
  });
  assert.equal(readingState.number, 0);

  assert.throws(() => {
    CurrentReadingStateSchema.parse({
      number: -1,
      page: 1,
      progress: 0.5,
      readDate: new Date("2026-01-01T00:00:00.000Z"),
    });
  });
});

test("ContentProgressDataSchema readChapters accepts 0 and rejects negatives", () => {
  const arrayParsed = ContentProgressDataSchema.parse({
    readChapters: [0, 2],
  });
  assert.deepEqual(arrayParsed.readChapters, [0, 2]);

  assert.throws(() => {
    ContentProgressDataSchema.parse({
      readChapters: [-1],
    });
  });

  const setParsed = ContentProgressDataSchema.parse({
    readChapters: new Set([0, 2]),
  });
  assert.deepEqual(setParsed.readChapters, new Set([0, 2]));

  assert.throws(() => {
    ContentProgressDataSchema.parse({
      readChapters: new Set([-1]),
    });
  });
});

test("ContentProgressDataSchema accepts legacy payloads without progress", () => {
  const parsed = ContentProgressDataSchema.parse({
    status: 1,
    readChapters: [1, 2],
    lastReadDate: new Date("2026-01-01T00:00:00.000Z"),
  });

  assert.deepEqual(parsed.readChapters, [1, 2]);
  assert.equal(parsed.status, 1);
});

test("ContentProgressDataSchema accepts optional progress payloads", () => {
  const progressOnly = ContentProgressDataSchema.parse({
    progress: 12.5,
  });
  assert.equal(progressOnly.progress, 12.5);

  const combined = ContentProgressDataSchema.parse({
    readChapters: [1, 5],
    progress: 12,
  });
  assert.deepEqual(combined.readChapters, [1, 5]);
  assert.equal(combined.progress, 12);

  assert.throws(() => {
    ContentProgressDataSchema.parse({
      progress: Number.POSITIVE_INFINITY,
    });
  });
});

test("getSetupState results are checked like other methods", async () => {
  const wrapped = wrapDelegateWithValidation({
    getSetupState: async () => ({ ready: false, message: "Add your server address." }),
  });
  assert.deepEqual(await wrapped.getSetupState(), { ready: false, message: "Add your server address." });

  const loose = wrapDelegateWithValidation({ getSetupState: async () => ({ ready: "no" }) });
  await assert.rejects(() => loose.getSetupState(), DelegateValidationError);
});

test("Library Sync preserves known zero and rejects invalid or mismatched requests", async () => {
  const item = { id: "1", title: "One", rating: 0 };
  const delegate = wrapDelegateWithValidation({
    pullLibrarySync: async (request) => ({
      scope: "ids", libraryIdentity: "user",
      results: (request.ids ?? ["alias"]).map(requestedID => ({ requestedID, state: "present", entry: { item, chapter: 0 } })),
    }),
    pushLibrarySync: async () => ({
      outcomes: [{ canonicalID: "1", kind: "update", result: "fields",
        status: { result: "conflict" }, progress: { result: "unchanged", value: 25 } }],
    }),
  });
  const value = await delegate.pullLibrarySync({ scope: "ids", ids: ["alias"] });
  assert.equal(value.results[0].entry.chapter, 0);
  assert.throws(() => delegate.pullLibrarySync({ scope: "ids", ids: ["alias", "alias"] }), DelegateValidationError);
  await assert.rejects(() => delegate.pullLibrarySync({ scope: "account" }), DelegateValidationError);

  const update = { canonicalID: "1", kind: "update", status: { value: 1, ifObserved: "planned" },
    progress: { atLeast: 22, observedChapter: 20 } };
  const request = { expectedLibraryIdentity: "user", changes: [update] };
  assert.equal((await delegate.pushLibrarySync(request)).outcomes[0].progress.value, 25);
  assert.throws(() => delegate.pushLibrarySync({ ...request, changes: [update, update] }), DelegateValidationError);
  assert.throws(() => delegate.pushLibrarySync({ ...request,
    changes: [{ ...update, progress: { atLeast: 10, observedChapter: 20 } }] }), DelegateValidationError);
  await assert.rejects(() => delegate.pushLibrarySync({ ...request,
    changes: [{ ...update, progress: { atLeast: 30, observedChapter: 20 } }] }), DelegateValidationError);
});

test("a slider is a stepper styled as one, and needs a range to slide across", () => {
  const { UIFormSchema } = require("../dist/validate");
  const { UISlider, UIStepper } = require("../dist");
  const form = (view) => ({ sections: [{ views: [view] }] });

  const slider = UISlider({ id: "speed", title: "Speed", lowerBound: 0, upperBound: 10, step: 1 });
  assert.equal(slider.stepper.props.style, "slider");
  assert.doesNotThrow(() => UIFormSchema.parse(form(slider)));
  assert.doesNotThrow(() => UIFormSchema.parse(form(UIStepper({ id: "count", title: "Count" }))));

  assert.throws(() => UIFormSchema.parse(form(UISlider({ id: "s", title: "S", lowerBound: 5, upperBound: 5 }))));
  assert.throws(() => UIFormSchema.parse(form(UIStepper({ id: "s", title: "S", lowerBound: 0, style: "slider" }))));
});

test("forms take buttons, text rows, subtitles and segmented pickers", () => {
  const { UIFormSchema, DelegateResultSchemaMap } = require("../dist/validate");
  const { UIButton, UIText, UIPicker, UIToggle } = require("../dist");
  const form = (...views) => ({ sections: [{ views }] });

  const options = [{ id: "en", title: "English" }];
  assert.doesNotThrow(() =>
    UIFormSchema.parse(
      form(
        UIButton({ id: "logout", title: "Log Out", role: "destructive", confirmation: "Log out?" }),
        UIText({ title: "Signed In As", text: "reader" }),
        UIToggle({ id: "nsfw", title: "Show Mature", subtitle: "Only on this device" }),
        UIPicker({ id: "lang", title: "Language", style: "segmented", options }),
      ),
    ),
  );
  assert.throws(() => UIFormSchema.parse(form(UIButton({ id: "", title: "Log Out" }))));
  assert.throws(() => UIFormSchema.parse(form(UIButton({ id: "x", title: "X", role: "danger" }))));

  const result = DelegateResultSchemaMap.onFormAction;
  assert.doesNotThrow(() => result.parse(undefined));
  assert.doesNotThrow(() => result.parse({ message: "Connected", reload: true, openURL: "https://example.com" }));
  assert.throws(() => result.parse({ openURL: "tel:5551234" }));
});

test("sources throw typed errors the app reads by name and kind", () => {
  const { SourceError } = require("../dist");
  const error = new SourceError("rateLimited", "Slow down", { retryAfter: 30 });
  assert.equal(error.name, "SourceError");
  assert.equal(error.kind, "rateLimited");
  assert.equal(error.retryAfter, 30);
  assert.ok(error instanceof Error);

  const { DelegateResultSchemaMap } = require("../dist/validate");
  const form = { sections: [{ views: [{ toggle: { props: { id: "a", title: "A" } } }] }] };
  assert.doesNotThrow(() => DelegateResultSchemaMap.onFormAction.parse({ form: { id: "rate", title: "Rate", form } }));
  assert.throws(() => DelegateResultSchemaMap.onFormAction.parse({ form: { id: "", title: "Rate", form } }));
});

test("handleURL turns a link into a destination, for hosts the configuration lists", () => {
  const { DelegateResultSchemaMap, SourceConfigurationSchema } = require("../dist/validate");
  assert.doesNotThrow(() => DelegateResultSchemaMap.handleURL.parse({ content: { props: "abc" } }));
  assert.doesNotThrow(() => DelegateResultSchemaMap.handleURL.parse(null));
  assert.doesNotThrow(() => SourceConfigurationSchema.parse({ urlHosts: ["mangadex.org"] }));
  assert.throws(() => SourceConfigurationSchema.parse({ urlHosts: ["https://mangadex.org/title"] }));
});

test("title actions are sections of buttons", () => {
  const { DelegateResultSchemaMap } = require("../dist/validate");
  const { UIButton } = require("../dist");
  const sections = [{ header: "Site", views: [UIButton({ id: "follow", title: "Follow on Site", state: "on" })] }];
  assert.doesNotThrow(() => DelegateResultSchemaMap.getContentActions.parse(sections));
  assert.doesNotThrow(() => DelegateResultSchemaMap.onContentAction.parse({ reload: true }));
  assert.throws(() => DelegateResultSchemaMap.getContentActions.parse([{ views: [] }]));
});
