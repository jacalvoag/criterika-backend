"""Validate an explicitly exported fictitious snapshot against the existing OpenAPI contract."""
import json,sys
from pathlib import Path
import yaml
from jsonschema import Draft202012Validator,FormatChecker
contract=yaml.safe_load((Path(__file__).parents[2]/'docs/openapi/criterika_openapi_v1.yaml').read_text())
schema={'$ref':'#/components/schemas/PersonalDataExport','components':contract['components']}
errors=list(Draft202012Validator(schema,format_checker=FormatChecker()).iter_errors(json.load(sys.stdin)))
if errors:
 for error in errors[:10]:print('/'.join(map(str,error.path))+': '+error.message,file=sys.stderr)
 raise SystemExit(1)
