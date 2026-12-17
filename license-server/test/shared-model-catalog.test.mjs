import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const accountSystem = await readFile(new URL('../account-system-base.mjs', import.meta.url), 'utf8');
const accountClient = await readFile(new URL('../../extension/account-client.js', import.meta.url), 'utf8');
const background = await readFile(new URL('../../extension/background.js', import.meta.url), 'utf8');
const clientControl = await readFile(new URL('../client-control.mjs', import.meta.url), 'utf8');
const adminHtml = await readFile(new URL('../public/admin-models.html', import.meta.url), 'utf8');
const adminJs = await readFile(new URL('../public/admin-models.js', import.meta.url), 'utf8');

test('shared model catalog separates native discovery from Chat cross-mode compatibility', () => {
  assert.match(accountSystem, /CREATE TABLE IF NOT EXISTS shared_model_catalog/);
  assert.match(accountSystem, /CREATE TABLE IF NOT EXISTS shared_model_catalog_state/);
  assert.match(accountSystem, /catalog_source TEXT NOT NULL DEFAULT 'discovered'/);
  assert.match(accountSystem, /function createManualSharedModelCatalog/);
  assert.match(accountSystem, /admin_shared_model_created_manual/);
  assert.match(accountSystem, /MODEL_ALREADY_EXISTS/);
  assert.match(accountSystem, /MODEL_IN_TRASH/);
  assert.match(accountSystem, /CREATE TABLE IF NOT EXISTS shared_model_account_seen/);
  assert.match(accountSystem, /native_request_model/);
  assert.match(accountSystem, /native_response_model/);
  assert.match(accountSystem, /chat_transport_model/);
  assert.match(accountSystem, /chat_response_model/);
  assert.match(accountSystem, /chat_lock_response_confirmed/);
  assert.match(accountSystem, /chat_lock_verified_count/);
  assert.match(accountSystem, /request_confirmed_account_count/);
  assert.match(accountSystem, /verified_account_count/);
  assert.match(accountSystem, /chat_lock_verified_account_count/);
  assert.match(accountSystem, /discovered_count=discovered_count\+1/);
});

test('catalog generation changes only when the shared catalog surface changes', () => {
  assert.match(accountSystem, /function sharedModelCatalogGeneration/);
  assert.match(accountSystem, /function bumpSharedModelCatalogGeneration/);
  assert.match(accountSystem, /if \(catalogChanged\) bumpSharedModelCatalogGeneration\(\)/);
  assert.match(accountSystem, /updateSharedModelCatalog/);
  assert.match(accountSystem, /deleteSharedModelCatalog/);
  assert.match(clientControl, /modelCatalogGeneration: modelCatalogGeneration\(\)/);
});

test('extension publishes the complete discovered account catalog and syncs by account plus generation', () => {
  assert.match(accountClient, /async function sharedModelCatalog/);
  assert.match(accountClient, /async function publishSharedModels/);
  assert.match(accountClient, /auth: true/);
  assert.match(background, /async function publishAccountModels\(accountCatalog, progress\)/);
  assert.match(background, /for \(const row of accountCatalog\?\.rows \|\| \[\]\)/);
  assert.match(background, /SHARED_MODEL_CATALOG_GENERATION_KEY/);
  assert.match(background, /SHARED_MODEL_CATALOG_ACCOUNT_KEY/);
  assert.match(background, /reason: accountChanged \? 'account_first_login'/);
  assert.match(background, /serverGeneration: lastServerModelCatalogGeneration/);
  assert.doesNotMatch(background, /void syncSharedKnownModels\(\)/);
});

test('admin model management supports batch delete and recycle-bin restore without contaminating a fresh discovery', () => {
  assert.match(accountSystem, /CREATE TABLE IF NOT EXISTS shared_model_catalog_trash/);
  assert.match(accountSystem, /CREATE TABLE IF NOT EXISTS shared_model_account_seen_trash/);
  assert.match(accountSystem, /function deleteSharedModelCatalogBatch/);
  assert.match(accountSystem, /function restoreSharedModelCatalogBatch/);
  assert.match(accountSystem, /recomputeCounts\.run\(model,model,model\)/);
  assert.match(accountSystem, /trash: sharedModelCatalogTrash\(\)/);
  assert.match(accountSystem, /DELETE FROM shared_model_catalog WHERE model_id=\?/);
  assert.match(accountSystem, /INSERT OR REPLACE INTO shared_model_account_seen_trash/);
  assert.match(accountSystem, /\/admin\/api\/account\/model-catalog\/restore/);
  assert.match(adminHtml, /模型回收站/);
  assert.match(adminHtml, /id="selectAllModels"/);
  assert.match(adminHtml, /id="deleteSelectedModels"/);
  assert.match(adminHtml, /id="selectAllTrash"/);
  assert.match(adminHtml, /id="restoreSelectedModels"/);
  assert.match(adminJs, /JSON\.stringify\(\{models\}\)/);
  assert.match(adminJs, /data-select-model/);
  assert.match(adminJs, /data-select-trash/);
  assert.match(adminJs, /\/admin\/api\/account\/model-catalog\/restore/);
});

test('admin model management can edit, disable and delete uploaded models', () => {
  assert.match(accountSystem, /\/admin\/api\/account\/model-catalog/);
  assert.match(adminHtml, /<h1>模型管理<\/h1>/);
  assert.match(adminHtml, /<h2>手动添加模型<\/h2>/);
  assert.match(adminHtml, /id="manualModelId"/);
  assert.match(adminHtml, /id="manualModelLabel"/);
  assert.match(adminHtml, /id="manualModelPicker"/);
  assert.match(adminHtml, /id="manualModelEnabled"/);
  assert.match(adminJs, /method:'POST'/);
  assert.match(adminJs, /catalogSource/);
  assert.match(adminHtml, /账户证据/);
  assert.match(adminHtml, /原生协议/);
  assert.match(adminHtml, /Chat 锁定协议/);
  assert.match(adminHtml, /Chat 兼容/);
  assert.match(adminJs, /requestConfirmedAccountCount/);
  assert.match(adminJs, /verifiedAccountCount/);
  assert.match(adminJs, /chatLockVerifiedAccountCount/);
  assert.match(adminJs, /method:'PUT'/);
  assert.match(adminJs, /method:'DELETE'/);
  assert.match(adminJs, /data-action="toggle"/);
  assert.match(adminJs, /aria-pressed/);
  assert.match(adminJs, /JSON\.stringify\(\{model,enabled\}\)/);
  assert.match(adminJs, /JSON\.stringify\(\{model,label,pickerMode\}\)/);
});


test('v0.5.176 recomputes native and Chat-lock verification counts from per-account evidence', () => {
  assert.match(accountSystem, /response_confirmed=MAX\(shared_model_account_seen\.response_confirmed,excluded\.response_confirmed\)/);
  assert.match(accountSystem, /chat_lock_response_confirmed=CASE WHEN excluded\.chat_lock_stage_complete=1/);
  assert.match(accountSystem, /chat_lock_request_confirmed=CASE WHEN excluded\.chat_lock_stage_complete=1/);
  assert.match(accountSystem, /clearUnprovenChatTransport\.run\(model\)/);
  assert.match(accountSystem, /verified_count=\(SELECT COUNT\(\*\) FROM shared_model_account_seen s WHERE s\.model_id=\? AND s\.response_confirmed=1\)/);
  assert.match(accountSystem, /chat_lock_verified_count=\(SELECT COUNT\(\*\) FROM shared_model_account_seen s WHERE s\.model_id=\? AND s\.chat_lock_response_confirmed=1\)/);
  assert.match(accountSystem, /chatLockResponseConfirmed/);
  assert.match(accountSystem, /chatLockVerifiedAccepted/);
});

test('v0.5.175 migration invalidates legacy request-only verification counts', () => {
  assert.match(accountSystem, /const responseConfirmedAdded = ensureColumn/);
  assert.match(accountSystem, /v0\.5\.174 and earlier counted request rewrite confirmation as model verification/);
  assert.match(accountSystem, /SET verified_count=\(/);
  assert.match(accountSystem, /s\.response_confirmed=1/);
  assert.match(accountSystem, /generation=generation\+1/);
});

test('admin enable flag is the only server choice exposure gate; verification is diagnostic', () => {
  const listStart = accountSystem.indexOf('  function sharedModelCatalog({');
  const listEnd = accountSystem.indexOf('\n  function sharedModelCatalogTrash()', listStart);
  const list = accountSystem.slice(listStart, listEnd);
  assert.match(list, /if \(clientEligibleOnly\) filters\.push\('c\.enabled=1'\)/);
  assert.doesNotMatch(list, /if \(clientEligibleOnly\)[\s\S]*EXISTS \(/);
  assert.match(list, /clientEligibleAccountCount/);
  assert.match(list, /lockSelectable: Boolean\(row\.enabled\)/);
  assert.match(adminJs, /button\.dataset\.action==='toggle'/);
  assert.match(adminJs, /model,enabled/);
  assert.match(adminJs, /method:'PUT'/);
  assert.match(adminHtml, /“保存”仅保存名称和 Picker/);
});

test('manual model verification status is independently editable and keeps four-stage account evidence immutable', () => {
  assert.match(accountSystem, /ensureColumn\('shared_model_catalog', 'verification_status_override'/);
  assert.match(accountSystem, /ensureColumn\('shared_model_catalog_trash', 'verification_status_override'/);
  assert.match(accountSystem, /verificationStatusOverride: row\.verification_status_override \|\| 'auto'/);
  assert.match(accountSystem, /verificationStatusSource: row\.verification_status_override !== 'auto' \? 'manual' : 'automatic'/);
  assert.match(accountSystem, /'INVALID_MODEL_VERIFICATION_STATUS'/);
  assert.match(accountSystem, /verification_status_override=excluded\.verification_status_override/);
  assert.match(accountSystem, /trash\.verification_status_override \|\| 'auto'/);
  assert.match(accountSystem, /current\.verification_status_override \|\| 'auto',current\.catalog_source \|\| 'discovered',deletedAt/);
  assert.match(adminHtml, /<th>验证状态<\/th>/);
  assert.match(adminJs, /data-field="verificationStatusOverride"/);
  assert.match(adminJs, /data-action="verification"/);
  assert.match(adminJs, /JSON\.stringify\(\{model,verificationStatusOverride\}\)/);
  assert.match(background, /verificationStatusSource: item\?\.verificationStatusSource === 'manual'/);
  assert.match(accountSystem, /if \(clientEligibleOnly\) filters\.push\('c\.enabled=1'\)/);
});
