#!/usr/bin/env node
// derive-spec.js - Build the minimal GitHub invitations OpenAPI document.
//
// The source of truth is the official GitHub REST API description at a pinned
// commit. This script keeps only the two invitation operations the
// github-extra MCP backend is allowed to expose and copies every component
// they reference (transitively), so the result is a valid OpenAPI document
// without carrying the whole GitHub API.
//
// Two transformations keep the document compatible with openapi-to-mcp:
//   - parameter $refs are inlined (the server only resolves Swagger 2 style
//     "#/parameters/..." references, not "#/components/parameters/...");
//   - examples are dropped (they are documentation, not behavior).
//
// Usage:
//   node github-extra/derive-spec.js [source.json] [output.json]
//
// Without arguments the source is downloaded from the pinned commit and the
// result is written to github-extra/openapi.json. To update: bump
// PINNED_COMMIT, run the script, review the diff and commit both files.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

// github/rest-api-description revision the committed spec was derived from.
const PINNED_COMMIT = "0c949b6ae5e662b4f8bbb697f0a73bb543e400fc";
const SOURCE_URL =
  "https://raw.githubusercontent.com/github/rest-api-description/" +
  PINNED_COMMIT +
  "/descriptions/api.github.com/api.github.com.json";

// The only operations the backend may expose. Everything else in the GitHub
// API description is discarded.
const OPERATIONS = [
  { path: "/user/repository_invitations", method: "get" },
  { path: "/user/repository_invitations/{invitation_id}", method: "patch" }
];

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

const SCRIPT_DIR = __dirname;
const DEFAULT_OUTPUT = path.join(SCRIPT_DIR, "openapi.json");

// Deep copy through JSON: the source document is plain JSON data.
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// Remove documentation-only examples from a copied subtree.
function stripExamples(value) {
  if (Array.isArray(value)) {
    for (const entry of value) stripExamples(entry);
    return value;
  }
  if (value && typeof value === "object") {
    delete value.example;
    delete value.examples;
    for (const entry of Object.values(value)) stripExamples(entry);
  }
  return value;
}

// Resolve a local "#/..." pointer against the source document.
function resolvePointer(document, pointer) {
  const parts = pointer
    .replace(/^#\//, "")
    .split("/")
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current = document;
  for (const part of parts) {
    current = current[part];
    if (current === undefined) throw new Error("unresolved reference: " + pointer);
  }
  return current;
}

// Inline parameter references; openapi-to-mcp cannot resolve the
// "#/components/parameters/..." form GitHub uses.
function inlineParameters(operation, source) {
  if (!Array.isArray(operation.parameters)) return operation;
  operation.parameters = operation.parameters.map((parameter) => {
    if (!parameter.$ref) return parameter;
    const resolved = clone(resolvePointer(source, parameter.$ref));
    const extra = Object.fromEntries(Object.entries(parameter).filter(([key]) => key !== "$ref"));
    return Object.assign(resolved, extra);
  });
  return operation;
}

// Collect every local component reference in a value.
function collectRefs(value, refs) {
  if (Array.isArray(value)) {
    for (const entry of value) collectRefs(entry, refs);
    return;
  }
  if (value && typeof value === "object") {
    if (typeof value.$ref === "string" && value.$ref.startsWith("#/components/")) refs.add(value.$ref);
    for (const entry of Object.values(value)) collectRefs(entry, refs);
  }
}

async function readSource(sourcePath) {
  if (sourcePath) return JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  const response = await fetch(SOURCE_URL);
  if (!response.ok) throw new Error("download failed: HTTP " + response.status + " " + SOURCE_URL);
  return response.json();
}

async function main() {
  const sourcePath = process.argv[2];
  const outputPath = process.argv[3] || DEFAULT_OUTPUT;
  const source = await readSource(sourcePath);

  // Keep only the allowed operations, with their path-level parameters.
  const paths = {};
  for (const { path: pathName, method } of OPERATIONS) {
    const pathItem = source.paths && source.paths[pathName];
    if (!pathItem || !pathItem[method]) throw new Error("operation missing upstream: " + method + " " + pathName);
    const kept = {};
    if (pathItem.parameters) kept.parameters = clone(pathItem.parameters);
    kept[method] = inlineParameters(stripExamples(clone(pathItem[method])), source);
    paths[pathName] = kept;
  }

  // Copy the transitive closure of referenced components.
  const rootRefs = new Set();
  collectRefs(paths, rootRefs);
  const queue = [...rootRefs];
  const components = {};
  const copied = new Set();
  while (queue.length > 0) {
    const ref = queue.shift();
    if (copied.has(ref)) continue;
    copied.add(ref);
    const [, , group, ...nameParts] = ref.split("/");
    const name = nameParts.join("/");
    const value = stripExamples(clone(resolvePointer(source, ref)));
    components[group] = components[group] || {};
    components[group][name] = value;
    const nested = new Set();
    collectRefs(value, nested);
    for (const nestedRef of nested) if (!copied.has(nestedRef)) queue.push(nestedRef);
  }
  // Deterministic output regardless of discovery order.
  for (const group of Object.keys(components)) {
    components[group] = Object.fromEntries(Object.entries(components[group]).sort(([a], [b]) => a.localeCompare(b)));
  }

  // Guard against accidentally widening the tool surface.
  const operationCount = Object.values(paths).reduce(
    (count, pathItem) => count + Object.keys(pathItem).filter((key) => HTTP_METHODS.includes(key)).length,
    0
  );
  if (operationCount !== OPERATIONS.length) {
    throw new Error("expected " + OPERATIONS.length + " operations, got " + operationCount);
  }

  const document = {
    openapi: source.openapi,
    info: {
      title: "GitHub repository invitations",
      version: source.info.version,
      description:
        "Minimal OpenAPI subset for GET /user/repository_invitations and " +
        "PATCH /user/repository_invitations/{invitation_id}, derived from " +
        "github/rest-api-description@" +
        PINNED_COMMIT +
        ". Regenerate with node github-extra/derive-spec.js."
    },
    servers: [{ url: "https://api.github.com" }],
    paths,
    components
  };

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(document, null, 2) + "\n");
  console.log("wrote " + outputPath + " (" + operationCount + " operations)");
}

main().catch((error) => {
  console.error(error && error.message ? error.message : error);
  process.exit(1);
});
