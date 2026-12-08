<!-- Moved out of CLAUDE.md on 2026-11-27 to keep session start small. Read when a task touches this area; keep it up to date. -->
# Campaign Overview sheet sync (the riskiest part)
- Spreadsheet `1e3ce1Q7uW5iH4FQqN9Oo_Dw5Y51UcBx87nOAz1wp6Tk`, tab found by its **name**: "Copy of CAMPAIGN OVERVIEW FY26/27".
- Layout: headers in row 2, example in row 3, data from row 4. Script: `sheets/CampaignOverviewSync.gs`, which lives inside the sheet.
- How rows link to campaigns:
  - A hidden Developer Metadata tag `stellar_campaign_id` on the row.
  - If there's no tag, Artist + Song + PO.
  - A new campaign takes the first empty row.
- Two-way sync: a sheet edit that differs from `campaign_sheet_sync.sheet_fields` gets copied into the campaign. If the campaign also has a pending platform edit, **the platform wins** and overwrites the row.
- What the OS writes in the sheet: "Invoicing Entity" (kept in step with the campaign's company), "Campaign Cost" and "Margin" from real spend (`campaign_sheet_rows.cost` = `campaign_summary.spend`; shown only once the tracker knows some spend, otherwise the sheet keeps what the team typed). A payout change sends just these two columns (`campaign_sheet_sync.cost_only`), so a sheet edit made in the same minutes isn't overwritten.
- It never writes the other invoicing columns, Comments, posts/deliverables columns or formula cells. Deleting a campaign leaves its row alone.
- Recreated tab: same name and layout means it keeps working. Missing rows are re-added only on the next change. Pasted-in values flow *into* the OS.
- New spreadsheet file: redeploy the script there, update SPREADSHEET_ID, and save the new web-app URL in `private.settings`.


## Moving to the official tab (item 18, built 2026-12-08)
- `private.settings.sheet_sync_tab` = the tab the sync uses (still "Copy of CAMPAIGN OVERVIEW FY26/27"). Change it first, then link.
- `campaign_sheet_links` (campaign_id, tab, may_write, sheet_row): for any tab other than the copy tab, a campaign writes only if it has a link row with may_write. `private.sheet_may_write(id)`; `claim_sheet_sync()` drops pushes that may not write (note "Not linked to the sheet tab …").
- Outside the copy tab: only tagged rows count, never append, never match by artist|song|PO, never delete (409); the Apps Script must answer `ping` with version 2 for that tab, otherwise everything stops.
- New sheet-sync actions: `export_tab` (read-only copy into `sheet_tab_exports`), `link_preview` (compare one campaign with its row → `sheet_link_review`; picks via `sheet_link_review_pick`; Campaign Cost and Campaign Market are OS-only), `link_campaign` (admin; needs the target tab switched, a live check < 6 h old and a pick for every difference).
- `same()` compares jsonb with sorted keys (fix 2026-12-08: the budget split was flagged as changed on every pull). European prices ("3.432,06") are read correctly on tabs other than the copy tab.
- Safety copy before the switch: `sheet_move_backups` ("before tab switch 2026-12-08").
- Apps Script v2 (`sheets/CampaignOverviewSync.gs`): tab from the request, `export` any tab read-only, `link_row`. Sam redeploys it (New version, same URL) and puts the secret back in line 17.
