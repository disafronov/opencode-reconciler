// Tests for the github-extra OpenAPI subset.
//
// github-extra/openapi.json is the contract of the optional invitation MCP
// backend: it must describe exactly the two allowed GitHub operations, with
// no way to reach another endpoint, method, body or header through a tool.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const SPEC = JSON.parse(fs.readFileSync(path.join(ROOT, "github-extra", "openapi.json"), "utf8"));
const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

// All operations in the document as [method, path, operation] triples.
function operations() {
  const result = [];
  for (const [pathName, pathItem] of Object.entries(SPEC.paths || {})) {
    for (const method of HTTP_METHODS) {
      if (pathItem[method]) result.push([method, pathName, pathItem[method]]);
    }
  }
  return result;
}

function parameters(operation) {
  return operation.parameters || [];
}

test("exposes exactly the two invitation operations", () => {
  const found = operations()
    .map(([method, pathName]) => method + " " + pathName)
    .sort();
  assert.deepEqual(found, ["get /user/repository_invitations", "patch /user/repository_invitations/{invitation_id}"]);
});

test("does not expose DELETE or any other method on the invitation path", () => {
  for (const [method, pathName] of operations()) {
    assert.ok(!(method === "delete" && pathName.startsWith("/user/repository_invitations")));
  }
});

test("GET /user/repository_invitations takes optional pagination parameters", () => {
  const [, , operation] = operations().find(([method]) => method === "get");
  const params = parameters(operation);
  for (const name of ["per_page", "page"]) {
    const parameter = params.find((candidate) => candidate.name === name);
    assert.ok(parameter, name + " is declared");
    assert.equal(parameter.in, "query");
    assert.equal(parameter.schema.type, "integer");
    assert.notEqual(parameter.required, true, name + " stays optional");
  }
});

test("PATCH /user/repository_invitations/{invitation_id} requires the invitation id", () => {
  const [, pathName, operation] = operations().find(([method]) => method === "patch");
  const params = parameters(operation);
  const parameter = params.find((candidate) => candidate.name === "invitation_id");
  assert.ok(parameter, "invitation_id is declared");
  assert.equal(parameter.in, "path");
  assert.equal(parameter.required, true);
  assert.equal(parameter.schema.type, "integer");
  assert.ok(pathName.includes("{invitation_id}"));
});

test("no operation takes a request body or a header parameter", () => {
  for (const [, , operation] of operations()) {
    assert.equal(operation.requestBody, undefined, "no request body override");
    assert.equal(parameters(operation).filter((parameter) => parameter.in === "header").length, 0);
    assert.equal(parameters(operation).filter((parameter) => parameter.$ref).length, 0, "parameters are inlined");
  }
});

test("every local reference resolves", () => {
  const refs = new Set();
  (function collect(value) {
    if (Array.isArray(value)) return value.forEach(collect);
    if (!value || typeof value !== "object") return;
    if (typeof value.$ref === "string") refs.add(value.$ref);
    Object.values(value).forEach(collect);
  })(SPEC);
  for (const ref of refs) {
    assert.ok(ref.startsWith("#/"), "only local references: " + ref);
    let current = SPEC;
    for (const part of ref.replace(/^#\//, "").split("/")) {
      current = current && current[part];
    }
    assert.ok(current !== undefined, "resolves: " + ref);
  }
});
