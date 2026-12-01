"""Verifica archivos y aplica las migraciones modulares con psql; solo requiere Python estándar y psql."""
from pathlib import Path
import hashlib,json,os,subprocess,sys
root=Path(__file__).resolve().parent
# Orden de aplicación; cada versión tiene su carpeta y su manifiesto con huellas SHA-256.
versions={'0001': 'migrations/0001_inicial', '0002': 'migrations/0002_auditoria_rectificacion_perfil', '0003': 'migrations/0003_propietario_auditoria_perfil', '0004': 'migrations/0004_marcas_idempotencia_vencida', '0005': 'migrations/0005_transicion_idempotencia', '0006': 'migrations/0006_retencion_bloqueos', '0007': 'migrations/0007_ejecucion_privacidad', '0008': 'migrations/0008_inactividad', '0009': 'migrations/0009_restauracion_privacidad', '0010': 'migrations/0010_retencion_indices_auditoria', '0011': 'migrations/0011_acceso_datos_personales', '0012': 'migrations/0012_encolado_cancelacion_privacidad', '0013': 'migrations/0013_auditoria_confirmacion_correo', '0014': 'migrations/0014_avisos_privacidad'}
fingerprints={}
for version,folder in versions.items():
 manifest=json.loads((root/folder/'manifest.json').read_text())
 if manifest['version']!=version:raise SystemExit('Manifiesto de migración inválido')
 for item in manifest['files']:
  path=(root/item['path']).resolve()
  if root not in path.parents or hashlib.sha256(path.read_bytes()).hexdigest()!=item['sha256']:
   raise SystemExit('Integridad inválida de archivo SQL: '+item['path'])
 fingerprint=hashlib.sha256(json.dumps(manifest['files'],sort_keys=True,separators=(',',':')).encode()).hexdigest()
 if fingerprint!=manifest['checksum']:raise SystemExit('Manifiesto de migración inválido')
 fingerprints[version]=fingerprint
psql=os.environ.get('PSQL_BIN','psql')
sets=[arg for version,fp in fingerprints.items() for arg in ('--set',f'huella_{version}={fp}')]
result=subprocess.run([psql,'-X','--no-password','--set','ON_ERROR_STOP=1',*sets,'--file',str(root/'aplicar.sql')],cwd=root)
sys.exit(result.returncode)
