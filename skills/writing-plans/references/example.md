# LIB-12: Family accounts see every card's loans

- Ticket: https://example.atlassian.net/browse/LIB-12
- Branch: feature/family-loans in ../library-app-lib-12-family-loans
- Plan file: ~/.agents/tmp/plans/library-app-lib-12-family-loans.md
- Status: Waiting for your decisions

## In short

A family account holder who has no books on their own card sees "No loans", even though other cards in the family have books out. We will show the account holder the loans from every card in the family. Account holders notice the difference; other family members keep seeing their own loans.

## Decisions for you

None. Settled in the plan:

- Loans are read for every family card on each page load, and load time is measured on a large family before the PR: the ticket asks for a correct list, not caching.

## How it works today

My loans page for an account holder with no books on their own card.

```text
( Account holder opens My loans )
              |
              v
[ BUG: the list reads only the account holder's card ]
              |
              v
< Any book out on that card? >--no-->[ BUG: "No loans" ]
              | yes
              v
[ Title and due date from own card only ]
```

## How it will work

```text
( Account holder opens My loans )
              |
              v
[ CHANGED: the list reads every card in the family ]
              |
              v
< Any book out on those cards? >--no-->[ "No loans" ]
              | yes
              v
[ Title, due date and card holder for the whole family ]

  Other family members: unchanged, own card only.
```

## What changes

| Area | Today | After | Why |
|---|---|---|---|
| My loans, account holder | Own card only; "No loans" when it is empty | Every family card | Ticket bullet 1 |
| My loans, other family member | Own card | Own card, unchanged | Only account holders were asked to see more |

## Confirmed intent

- Outcome: account holders see the loans and due dates for the whole family.
- User: family account holders on the My loans page.
- Why now: account holders with an empty card see "No loans" and miss due dates.
- Success: an account holder with an empty card sees the family's loans; other members see no change.
- Constraint: no schema change; no data beyond what the account holder can already see.
- Out of scope: renewing books, reminders, caching, page layout.
- Your yes: "yes, that's it"

## Steps

- [ ] 1. Show account holders the loans from every family card, and keep other members on their own card.
  - Files: app/controllers/loans_controller.rb, spec/controllers/loans_controller_spec.rb
  - Done when: an account holder with an empty card sees the family's loans, and another member still sees only their own, in the loans controller spec.
- [ ] 2. Browser check as an account holder and another member, and time the page on a large family.
  - Files: none
  - Done when: both see the expected list and the timing is in the PR.

## Tests

- An account holder with an empty card and two family books out sees both, with due dates. (`spec/controllers/loans_controller_spec.rb`)
- A member with one book out does not see a book on another family card. (`spec/controllers/loans_controller_spec.rb`)

## Checks

```
TEST_ENV_NUMBER=12 bundle exec rspec spec/controllers/loans_controller_spec.rb
bundle exec rubocop app/controllers/loans_controller.rb spec/controllers/loans_controller_spec.rb
```

## Risks and not doing

Risks:
- Slow page for a large family: measured before the PR (settled in Decisions).

Not doing:
- Caching the loan list.

Follow-up ticket suggestions:
- Cache the family loan list if the measured load time on large families is too slow.

## Appendix

### Root cause

- The loan list loops over `current_user.card.loans` even for account holders: `app/controllers/loans_controller.rb:18-24`.
- The fines page already reads every family card for an account holder: `app/controllers/fines_controller.rb:12-20`.

### Request (verbatim)

> Can the account holder see what the whole family has out, with the due dates?

## Log

- 2026-10-29: plan written.
- 2026-10-29: Plan review (codex): changes needed, the missing due date column taken.
