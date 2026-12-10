# Codex coding rules

Codex reads this file before writing or reviewing code; Claude skips it. Rule numbers are shared with `AGENTS-RULES.md`, so a rule moves between the two files whole.

## Ruby / Rails

### 1. Follow Ruby naming conventions
Use `snake_case` for methods/variables, `CamelCase` for classes/modules, `SCREAMING_SNAKE_CASE` only for true constants.

**Don't:** `MAX_BATCH_SIZE = ENV.fetch('BATCH_SIZE', 100).to_i` (config, not const) | **Do:** `def max_batch_size; ENV.fetch('BATCH_SIZE', 100).to_i; end`

### 2. Prefer composition over inheritance
Use modules/concerns. Keep inheritance chains shallow (max 2–3 levels).

**Don't:** `class Admin < Reporter < Exporter < Base; end` | **Do:** `class Admin; include Exportable; include Auditable; end`

### 3. Keep controllers thin
Controllers: params → service/model → respond. Business logic in models, services, or form objects.

### 4. Use strong parameters
Never `params.permit!`. Always explicitly whitelist.

**Don't:** `def user_params; params.require(:user).permit!; end` | **Do:** `params.require(:user).permit(:name, :email, ...)`

### 5. Avoid N+1 queries
Use `includes`, `preload`, or `eager_load` for accessed associations.

**Don't:** `Post.all.each { |p| puts p.author.name }` | **Do:** `Post.includes(:author).each { |p| puts p.author.name }`

### 6. Use scopes and query objects
Prefer named scopes over raw `where` chains.

**Don't:** `User.where(active: true).where('created_at > ?', 30.days.ago)` | **Do:** `scope :active, -> { where(active: true) }`

### 7. Validate at the model level
Models are the last line of defense.

**Do:** `validates :email, presence: true, uniqueness: true`

### 8. Use `frozen_string_literal: true`
Add the magic comment to every Ruby file.

**Do:** `# frozen_string_literal: true` at the top of each file.

### 9. Prefer `find_by` over `where(...).first`
More readable, returns single record or `nil`.

**Don't:** `User.where(email: e).first` | **Do:** `User.find_by(email: e)`

### 10. Don't `rescue Exception`
Rescue `StandardError` or specific error classes. `Exception` catches `SignalException`, `SystemExit`, etc.

**Don't:** `rescue Exception => e` | **Do:** `rescue Net::HTTPError, Timeout::Error => e`

### 11. Use `present?` / `blank?` idiomatically
Don't chain `present?` on booleans; use direct checks.

**Don't:** `return if admin.present?` (admin is boolean) | **Do:** `return if admin`

### 12. Keep migrations reversible
Use `change` over `up`/`down` when possible. Implement both halves if needed.

**Don't:** `def up; execute "UPDATE ..."; end` (no down) | **Do:** `def change; add_column :users, :status, :string, default: 'active'; end`

## ViewComponent

### 13. Never use `raw` or `html_safe`
Use slots, partials, and `tag.*` helpers. HTML-as-strings is brittle and an XSS vector.

**Don't:** `<%= raw "<span class='badge'>#{user.name}</span>" %>` | **Do:** `<%= tag.span(user.name, class: 'badge') %>`

### 14. Use polymorphic slots for multi-content components
Use `renders_one` / `renders_many` with `types:`. Don't manually instantiate and call `render_in`.

**Do:** `renders_many :items, types: { text: TextItemComponent, link: LinkItemComponent }`

### 16. Clear, use-case-driven naming
Method names describe *why* they exist, not just *what* they return.

**Don't:** `inline?` | **Do:** `within_filters?`

## Frontend / JavaScript

### 17. No double-wiring of Stimulus actions
If A internally calls B, don't wire both to the same event. B will execute twice.

**Don't:** `data-action="input->filter#apply input->filter#refresh"` with `apply() { this.refresh() }` | **Do:** Wire only `apply`; let it call `refresh` internally.

### 18. Scope DOM queries
Don't use broad selectors like `[aria-expanded="true"]`. Scope to component targets.

**Don't:** `document.querySelectorAll('[aria-expanded="true"]')` | **Do:** `this.triggerTargets.filter(t => t.getAttribute('aria-expanded') === 'true')`

### 21. Use `const` by default
Only `let` when reassignment is needed. Never `var`.

**Don't:** `let result = fn()` (never reassigned) | **Do:** `const result = fn()`

### 22. Prefer early returns
Avoid deep nesting with guard clauses.

**Don't:**
```js
if (user) { if (user.active) { if (user.sub) { work() } } }
```
**Do:**
```js
if (!user?.active) return; if (!user.sub) return; work()
```

### 23. No `console.log` in production code
Remove debug statements before committing.

**Don't:** `console.log('got', data)` in committed code | **Do:** Remove it or route through a logger.

### 24. Use semantic HTML
Prefer `<button>` over `<div onclick>`. Use proper ARIA and keyboard navigation.

**Don't:** `<div class="btn" onclick="submit()">Save</div>` | **Do:** `<button type="button" data-action="click->form#submit">Save</button>`

### 25. CSS: utility-first with Tailwind
Prefer utility classes. Keep custom CSS for complex animations or reusable patterns only.

**Don't:** One-off `.card-wrapper { padding: 16px; }` | **Do:** `class="tw-p-4 tw-rounded-lg"`

## Security

### 26. Never commit secrets
No API keys, passwords, tokens, or credentials in code. Use env vars or Rails credentials.

**Don't:** `STRIPE_KEY = 'sk_live_...'` | **Do:** `Rails.application.credentials.stripe[:secret_key]`

### 27. Sanitize user input
Escape user-provided content in views. Use Rails' built-in escaping (`<%= %>`). Never bypass with `raw`/`html_safe` on user data.

**Don't:** `<%= raw @comment.body %>` | **Do:** `<%= @comment.body %>`

### 28. Use parameterized queries
Never interpolate user input into SQL. Use ActiveRecord methods or parameterized `where`.

**Don't:** `User.where("name = '#{params[:name]}'")` | **Do:** `User.where(name: params[:name])`

### 29. Validate file uploads
Check content type, size, and filename. Don't trust client MIME types alone.

**Do:** `validates :avatar, content_type: { in: %w[image/png image/jpeg] }, size: { less_than: 5.megabytes }`

## General

### 35. Clean up the dead code your change leaves
Remove the files, partials, methods, imports and variables your change made unused. Dead code that was already there: mention it in the report and delete it only when the user asks or the task is a cleanup (rule 55).

**Don't:** Leave the old helper behind after replacing its only caller | **Do:** `grep -r 'old_helper'`; if zero hits outside its definition, delete it with the change that orphaned it.

### 37. Prefer explicit over clever
Write code a new team member understands without context. Avoid metaprogramming unless it truly simplifies.

**Don't:** `%i[...].each { |attr| define_method("formatted_#{attr}") { ... } }` | **Do:** Write each method explicitly.

## Forms & Turbo (Rails + Hotwire)

### 39. One form, multiple submit buttons — don't split into N forms
Use one `<form>` with two `type="submit"` buttons differentiated by `name=...`. Two separate forms orphan inputs and break layout.

## Code comments

### 62. Comments explain why, not what
In code you write, a comment says why the code is the way it is: a constraint, a workaround, a non-obvious decision. Do not add a comment that restates what the next line does. Leave existing comments alone unless the change makes them wrong (rule 55).

**Don't:** `# increment the counter` above `count += 1` | **Do:** `# Payers resend the same claim; count each claim id once`
