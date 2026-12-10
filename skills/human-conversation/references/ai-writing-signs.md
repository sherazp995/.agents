# Signs of AI writing (full catalogue)

Source: [Wikipedia:Signs of AI writing](https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing), WikiProject AI Cleanup, read from its raw wikitext on 2026-12-10. Word lists are copied from the page. Each group ends with what it means for our chat replies and prose docs. Commit messages and PR text follow their own rules (rule 48, `pr-details`); section 9 is only background for them. Sections that only make sense on Wikipedia are kept so the list stays complete, marked "Wikipedia only".

The page's own framing applies here too: these are symptoms. Fixing one word does not fix a reply that is vague, padded or wrong. Rewrite the thought, not just the phrase. `scripts/ai_tells.py` flags many of these automatically.

## 1. Caveats

1. **AI detection tools** (GPTZero, Pangram) have real error rates and are fooled by paraphrasing or unseen models. Never rely on them alone.
2. **Human detection ability** is poor: studies found near chance results for most readers. Trained annotators did better (about 90% caught, 3.3% false flags).

For us: the checker is a prompt to reread, not a verdict.

## 2. Content

LLMs regress to the mean: specific facts get replaced by generic, positive, important-sounding statements.

1. **Undue emphasis on significance, legacy and broader trends.** Words: *stands/serves as, is a testament/reminder, a crucial/pivotal/vital/significant/key role/moment, underscores/highlights its importance/significance, reflects broader, symbolizing its ongoing/enduring/lasting, contributing to the, setting the stage for, marking/shaping the, represents/marks a shift, key turning point, evolving landscape, focal point, indelible mark, deeply rooted, forms part of the wider, distinction [matters/is important] because*.
2. **Claims the topic influenced discussions about related topics.** Words: *has/have shaped conversations/discussions/debate about*, often in a triad.
3. **Undue emphasis on notability, attribution and media coverage.** Words: *independent coverage, local/regional/national media outlets, music/business/tech outlets, trade publications, cited/featured/profiled in*.
4. **Undue emphasis on identification by primary or tertiary sources.** Words: *databases/records/listings/filings identify/list/describe X as, was identified by [source] as, is listed in, their professional profile lists*.
5. **Undue emphasis on online presence.** Words: *maintains an active / a strong digital presence, social media presence*.
6. **Superficial analyses**: a clause tacked on with an -ing verb that claims meaning without evidence. Words: *highlighting/underscoring/emphasizing..., ensuring..., reflecting/symbolizing..., contributing to..., cultivating/fostering..., encompassing..., enhancing..., valuable insights, align/resonate with*.
7. **Vague expression of connection or association.** Words: *in connection with/to, connected with/to, in association with, associated with*.
8. **Vague attributions and overgeneralized opinions.** Words: *Industry reports, Observers have cited, Experts argue, Some critics argue, several sources* (when only a few are cited), *such as* (before a list that is actually complete).
9. **Outline-like conclusions about challenges and future prospects.** Words: *Despite its... faces several challenges, Despite these challenges, Challenges and Legacy, Future Outlook*.
10. **An "Awards and recognition" section** added by reflex.

For us: say the concrete thing. "The retry now runs once" beats "this change plays a pivotal role in ensuring reliability". Don't add "this highlights..." tails, don't attribute views to unnamed "experts", don't end with a "challenges and next steps" paragraph unless there is a real next step.

## 3. Language and grammar

1. **High density of "AI vocabulary".** One or two may be chance; many is one of the strongest tells. Take the list literally (synonyms are not implied). Page list: *Additionally* (starting a sentence), *align with, boasts* (meaning "has"), *bolstered, crucial, deep dive, delve, emphasizing, enduring, enhance, fostering, garner, highlight* (verb), *interplay, intricate/intricacies, landscape* (abstract), *meticulous/meticulously, pivotal, robust, showcase, tapestry* (abstract), *testament, underscore* (verb), *valuable, vibrant*. By era:
   - 2023 to mid 2024: Additionally, boasts, bolstered, crucial, delve, emphasizing, enduring, garner, intricate, interplay, key, landscape, meticulously, pivotal, underscore, tapestry, testament, valuable, vibrant.
   - Mid 2024 to mid 2025: align with, bolstered, crucial, emphasizing, enhance, enduring, fostering, highlighting, pivotal, showcasing, underscore, vibrant.
   - Mid 2025 to mid 2026: emphasizing, enhance, highlighting, showcasing, plus the notability words in section 2, item 3.
   - Mid 2026 on: challenge, clearer, dependable, echoed, foster, leverage, matters, multifaceted, practical, prioritize, quietly, steady, universally; also shorter 8 to 20 word sentences and only commas and periods.
   - Grok: causal, empirical, correlate, underscore.
2. **Avoiding plain "is"/"are".** Words: *serves as, stands as, marks, functions as, operates as, represents, boasts, features, maintains, offers, refers to*.
3. **Negative parallelisms**, which pretend to correct a misconception nobody had:
   - *Not just X, but also Y*: "not only... but...", "it is not just..., it's...".
   - *Not X, but Y*: "It's not..., it's...", "no..., no..., just...".
   - *Y rather than X*: the reversed form, very common in recent output.
4. **Treating a list title or broad topic as a proper noun** ("X refers to...") in an opening sentence.
5. **Rule of three**: forced triads of adjectives, nouns or clauses.

For us: write "is" when you mean is. Use "rather than" and "not X but Y" only when someone actually holds the X view. Don't group in threes by habit; give the number of items there really are.

## 4. Style

1. Title Case headings instead of sentence case.
2. Overused bold in prose, or stray asterisks.
3. Inline-header vertical lists (bullets that start with a **Bold label:**).
4. Wrong heading levels (a top heading repeating the title, several level 1 headings).
5. Emoji at the start of headings or list items.
6. Curly quotes and apostrophes (“ ” ’) instead of straight ones.

For us: sentence case headings, and only when the reply needs navigation. Bold sparingly, no bold-label bullets for simple content, no emoji decoration, straight quotes.

## 5. Communication intended for the user

1. **Collaborative communication**: chatbot talk left in the output. Words: *a Wikipedia-style article, I hope this helps, Of course!, Certainly!, You're absolutely right!, Would you like..., is there anything else, let me know, more detailed breakdown, here is a..., check/verify/confirm... before publishing*.
2. **Hedging disclaimers about sources and usage.**
   - Mid 2026 on: *[claim] should be treated/presented as... rather than..., based on available information, ...does not by itself establish..., While specific details are limited/scarce, not widely available/documented/disclosed, in the provided/available sources / search results*.
   - 2024 to 2025: formulaic "this is not documented" claims, *maintains a low profile*.
   - 2023 to 2024: didactic disclaimers, *it's important to note/remember*, advice to the reader.
3. **Phrasal templates and placeholder text**: unfilled template text, *[Your Name]*, *Add if available*.
   - Date placeholders: *2025-XX-XX*.
   - URL placeholders: *INSERT_SOURCE_URL_##, INSERT_WEBSITE_URL_HERE, PASTE_YOUTUBE_VIDEO_URL_HERE, SOURCE_PUBLISHER*, example.com/source1.

For us: no stock openers or closers, no "based on the available information" throat clearing. If evidence is thin, say exactly what you checked and what you didn't. Never leave placeholders in a reply or doc.

## 6. Markup irregularities (Wikipedia only, partly)

Markdown in wikitext (`**bold**`, `#` headings, `---`, `[text](url)`, code fences labelled `wikitext`), leaked citation tokens such as `contentReference[oaicite:1]` or `oai_citation`, nonexistent categories and templates.

For us: Markdown is our native format, so only the leaked tokens apply. Never output citation tokens or invented tool syntax.

## 7. Citations

1. Several dead links that the Internet Archive never saw.
2. Invalid ISBN checksums, DOIs that don't resolve.
3. DOIs that resolve to unrelated papers.
4. Book citations with no page numbers, or pages that don't support the claim.
5. Odd reference use: a ref after every sentence, irrelevant links, the ↩ character.
6. Tracking parameters: `utm_source=chatgpt.com`, `utm_source=openai`, `utm_source=copilot.com`, `referrer=grok.com`; links to search result pages instead of sources.
7. Named references declared but never used.

For us: every link, file path, line number, command and API name we cite must be real and checked. Don't paste URLs with tracking parameters. Link the page, not a search.

## 8. Comment-specific indicators (discussion replies)

Misquoted policies and made-up shortcuts; banners pasted into comments; long comments split into titled sections; claiming "human effort" or "these are my thoughts"; asking critics to say exactly what to fix; calling concerns "speculation"; urging everyone to "focus on content"; a clerk or customer-service tone ("I have carefully reviewed", "apologize for any inconvenience I may have caused", "please point them out to me and I will resolve them").

For us: quote rules exactly or not at all. When wrong, name the mistake ("I missed the empty case"), don't apologize for inconvenience that "may have" happened. No sectioned essays in a chat reply.

## 9. Edit summaries

1. Templated summaries; older ones first person with AI vocabulary, emoji, lists, Markdown; newer ones exhaustively procedural.
2. **Canned assurance of following the rules.** Words: *ensured that... adheres to, refined, enhanced, enriched, streamlined, improved, in compliance/complies with, [guidelines/style/standards], revised, verifiability, neutrality, neutral tone, encyclopedic tone, clarity, flow*.
3. **Procedural statements.** Words: *preserved/preserving, retained/retaining, avoided/avoiding, ensured/ensuring, aimed/aiming to*; shape "Revised X to improve Y while preserving Z".
4. **Stressing that sources are present or reliable.** Words: *with sourced information, added verified content, with independent/reliable/secondary/peer-reviewed sources*.
5. **Naming parameters and markup details** for no reason.
6. **Citing reviewer feedback** as the reason ("addressed reviewer feedback").

Background only: these are Wikipedia edit summary formulas. The checker flags just the phrases no normal commit uses (neutral tone, clarity and flow, added sourced content), because "while preserving behaviour" or "addressed reviewer feedback" are ordinary in commits.

## 10. Miscellaneous

1. A sudden shift in writing style.
2. "Submission statements" in drafts ("Reviewer note: this subject is notable because...").
3. Maintenance templates placed in advance (Wikipedia only).
4. Canned user pages: *Welcome To My User Page!, About Me, My Interests, Let's Connect!, Happy Editing!* (Wikipedia only, but the canned-template shape applies to READMEs too).
5. Permissions gaming: many harmless edits, then spam (Wikipedia only).
6. Differences between models: ChatGPT and Grok add broad context; Gemini and Claude are more concise.
7. Content bias: Western skew, more hallucination in less covered languages and topics.

## 11. Signs of human writing

1. Text older than ChatGPT's launch (30 November 2022).
2. The writer can explain their own choices and mistakes.
3. Syntax humans use more than models:
   - simple is/has phrases (*there is a, it has a*);
   - plain verbs (*wrote, moved, used, tried, died* over *authored, relocated, utilized, attempted, passed away*);
   - superlatives and definite claims (*one of the best, is the only, was the first*);
   - qualifiers and intensifiers (*very, perhaps, tends to*);
   - the odd wordy construction (*as a result of, in order to, the fact that*).

For us: plain verbs, plain "is", and a committed claim when the evidence supports it.

## 12. Ineffective indicators (don't treat these as tells)

Perfect grammar; mixed casual and formal registers; "bland" or "robotic" prose; fancy or academic prose in general (only the specific words count); transition words in isolation (*Additionally, Consequently, Notably*); unsourced content; bizarre wikitext; correct wikitext.

For us: don't over-correct into sloppy writing. Good grammar and an occasional "Additionally" are fine.

## 13. Historical indicators (older models)

1. **Promotional language** (2023 to 2025). Words: *boasts a, vibrant, rich, profound, enhancing, showcasing, exemplifies, commitment to, natural beauty, nestled, in the heart of, groundbreaking, renowned, featuring, diverse array*.
2. **Knowledge cutoff statements** (2022 to 2023): *Up to my last training update, as of my last knowledge update*.
3. **Section summaries**: *In summary, In conclusion, Overall*.
4. **Prompt refusals**: *as an AI language model, as a large language model, I cannot offer medical advice, but I can..., I'm sorry*.
5. **Overuse of em dashes** (2022 to September 2026), usually spaced, where people would use a comma, colon or parentheses. A July 2026 study found Claude used them more than professional writers. Newer models that ban dashes swing to only commas and periods, which is its own tell.
6. **Abrupt cut offs** mid text.
7. **Outdated access dates** far older than the edit.
8. **Elegant variation**: cycling synonyms for one subject instead of repeating its name.

For us: no em dashes (house rule 45), but vary punctuation naturally with colons, parentheses and semicolons where they fit. Keep calling a thing by one name.
