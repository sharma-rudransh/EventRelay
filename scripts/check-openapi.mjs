import SwaggerParser from "@apidevtools/swagger-parser";

const spec = await SwaggerParser.validate("docs/openapi.yaml", {
  resolve: { external: false },
});
console.log(
  "Validated OpenAPI",
  spec.openapi,
  "with",
  Object.keys(spec.paths).length,
  "paths.",
);
