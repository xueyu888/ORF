const fs = require("node:fs");
const path = require("node:path");
const { app, safeStorage } = require("electron");

const DESKTOP_CREDENTIALS_MAX_ACCOUNTS = 10;
const DESKTOP_CREDENTIALS_FILE_NAME = "saved-login-accounts.v1.json";

function isDesktopCredentialVaultAvailable() {
  return Boolean(safeStorage?.isEncryptionAvailable?.());
}

function desktopCredentialsFilePath() {
  return path.join(app.getPath("userData"), "credentials", DESKTOP_CREDENTIALS_FILE_NAME);
}

function listDesktopCredentialAccounts() {
  return readDesktopCredentialRecords()
    .map((record) => ({
      displayName: cleanCredentialText(record.displayName),
      email: record.email,
      id: record.id,
      updatedAt: record.updatedAt,
    }))
    .sort((first, second) => Date.parse(second.updatedAt) - Date.parse(first.updatedAt))
    .slice(0, DESKTOP_CREDENTIALS_MAX_ACCOUNTS);
}

function readDesktopCredentialPassword(accountId) {
  const record = readDesktopCredentialRecords().find((item) => item.id === accountId);
  if (!record) return null;
  try {
    return safeStorage.decryptString(Buffer.from(record.encryptedPassword, "base64"));
  } catch {
    return null;
  }
}

function upsertDesktopCredentialAccount(input) {
  const records = readDesktopCredentialRecords();
  const previous = records.find((record) => record.email === input.email);
  const existing = records.filter((record) => record.email !== input.email);
  const record = {
    displayName: cleanCredentialText(input.displayName) ?? previous?.displayName,
    email: input.email,
    encryptedPassword: safeStorage.encryptString(input.password).toString("base64"),
    id: credentialAccountId(input.email),
    updatedAt: new Date().toISOString(),
  };
  writeDesktopCredentialRecords([record, ...existing].slice(0, DESKTOP_CREDENTIALS_MAX_ACCOUNTS));
  return listDesktopCredentialAccounts();
}

function deleteDesktopCredentialAccount(accountId) {
  writeDesktopCredentialRecords(readDesktopCredentialRecords().filter((record) => record.id !== accountId));
  return listDesktopCredentialAccounts();
}

function readDesktopCredentialRecords() {
  const filePath = desktopCredentialsFilePath();
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(toDesktopCredentialRecord)
      .filter(Boolean)
      .sort((first, second) => Date.parse(second.updatedAt) - Date.parse(first.updatedAt))
      .slice(0, DESKTOP_CREDENTIALS_MAX_ACCOUNTS);
  } catch {
    return [];
  }
}

function writeDesktopCredentialRecords(records) {
  const filePath = desktopCredentialsFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tempPath, filePath);
  fs.chmodSync(filePath, 0o600);
}

function desktopCredentialInput(input) {
  if (!input || typeof input !== "object") return null;
  const email = normalizeCredentialEmail(input.email);
  const password = typeof input.password === "string" ? input.password : "";
  if (!email || !password) return null;
  return {
    displayName: cleanCredentialText(input.displayName),
    email,
    password,
  };
}

function toDesktopCredentialRecord(value) {
  if (!value || typeof value !== "object") return null;
  const email = normalizeCredentialEmail(value.email);
  const encryptedPassword = typeof value.encryptedPassword === "string" ? value.encryptedPassword : "";
  if (!email || !encryptedPassword) return null;
  return {
    displayName: cleanCredentialText(value.displayName),
    email,
    encryptedPassword,
    id: credentialAccountId(email),
    updatedAt: validIsoDate(value.updatedAt) ?? new Date(0).toISOString(),
  };
}

function credentialAccountId(email) {
  return normalizeCredentialEmail(email);
}

function normalizeCredentialEmail(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function cleanCredentialText(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text || undefined;
}

function validIsoDate(value) {
  if (typeof value !== "string" || !value) return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

module.exports = {
  deleteDesktopCredentialAccount,
  desktopCredentialInput,
  isDesktopCredentialVaultAvailable,
  listDesktopCredentialAccounts,
  normalizeCredentialEmail,
  readDesktopCredentialPassword,
  upsertDesktopCredentialAccount,
};
