"""Pruebas PostgreSQL reales sobre una BD nueva cuyo nombre empiece por criterika_prueba_."""
from pathlib import Path
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
import os,sys,subprocess,json,uuid,unittest,threading,tempfile,shutil,hashlib
import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb

ROOT=Path(__file__).resolve().parents[1]
def uid(n):return uuid.UUID(f'00000000-0000-4000-8000-{n:012d}')
ADMIN=uid(1);PLAYER=uid(10);OTHER=uid(11);UNIT=uid(100);LEVEL=uid(101);REV=uid(300);ATTEMPT=uid(400)
def connect(**kw):return psycopg.connect(**kw)
def context(c,kind='MANTENIMIENTO',actor=None):
 c.execute('SELECT criterika.establecer_contexto(%s,%s,%s,%s)',(kind,actor,uuid.uuid4(),'Prueba automatizada de integridad y concurrencia.'))
@contextmanager
def sandbox(kind='MANTENIMIENTO',actor=None,app=False):
 c=connect()
 try:
  if app:c.execute('SET LOCAL ROLE criterika_app')
  context(c,kind,actor)
  yield c
 finally:c.rollback();c.close()
def new_attempt(c,player=PLAYER,approved=False):
 ident=uuid.uuid4()
 c.execute('''INSERT INTO criterika.intentos_nivel(id,jugador_id,nivel_id,revision_id,estado,
 motivo_finalizacion,finalizado_en,zona_horaria,gemas_previstas,xp_prevista)
 VALUES(%s,%s,%s,%s,%s,%s,%s,'America/Mexico_City',150,100)''',
 (ident,player,LEVEL,REV,'APROBADO' if approved else 'EN_CURSO','TODAS_SUPERADAS' if approved else None,
  c.execute('SELECT transaction_timestamp()').fetchone()[0] if approved else None))
 return ident
def credit(c,player,amount):
 correction=uuid.uuid4();old=c.execute('SELECT gemas_saldo FROM criterika.estados_jugador WHERE cuenta_id=%s FOR UPDATE',(player,)).fetchone()[0]
 c.execute("INSERT INTO criterika.correcciones_administrativas(id,jugador_id,tipo,cantidad,motivo) VALUES(%s,%s,'GEMAS',%s,'Saldo ficticio para prueba de transacción.')",(correction,player,amount))
 c.execute("INSERT INTO criterika.movimientos_gemas(jugador_id,tipo,cantidad,saldo_posterior,correccion_id) VALUES(%s,'AJUSTE_ADMIN',%s,%s,%s)",(player,amount,old+amount,correction))
 c.execute('UPDATE criterika.estados_jugador SET gemas_saldo=%s WHERE cuenta_id=%s',(old+amount,player))
def create_player(balance=0,lives=5):
 ident=uuid.uuid4();email=f'{ident}@example.invalid'
 with connect() as c:
  context(c)
  c.execute("INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento) VALUES(%s,'JUGADOR',%s,%s,'$argon2id$PRUEBA_NO_AUTENTICABLE','Persona ficticia','Ejemplo','2000-01-01')",(ident,email,email))
  c.execute("INSERT INTO criterika.estados_jugador(cuenta_id,vidas_totales,proxima_regeneracion_en) VALUES(%s,%s,CASE WHEN %s<5 THEN now()+interval '1 hour' END)",(ident,lives,lives))
  if balance:credit(c,ident,balance)
 return ident

class DatabaseTests(unittest.TestCase):
 @classmethod
 def setUpClass(cls):
  with connect(autocommit=True) as c:
   db=c.execute('SELECT current_database()').fetchone()[0]
   if not db.startswith('criterika_prueba_'):raise RuntimeError('Se requiere una BD nueva criterika_prueba_*')
   if c.execute('SELECT count(*) FROM criterika.cuentas').fetchone()[0]:raise RuntimeError('Las pruebas requieren datos vacíos; no se modifica una BD existente')
   c.execute((ROOT/'fixtures/00_datos_prueba.sql').read_text())

 def test_01_tablas(self):
  with sandbox() as c:self.assertEqual(c.execute("SELECT count(*) FROM pg_tables WHERE schemaname='criterika'").fetchone()[0],54)
 def test_02_relaciones(self):
  with sandbox() as c:self.assertEqual(c.execute("SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON c.connamespace=n.oid WHERE n.nspname='criterika' AND contype='f'").fetchone()[0],88)
 def test_03_datos_tecnicos(self):
  with sandbox() as c:self.assertEqual(c.execute('SELECT count(*) FROM criterika.estados_tareas').fetchone()[0],5)
 def test_04_reaplicar(self):
  result=subprocess.run([sys.executable,ROOT/'aplicar.py'],text=True,capture_output=True)
  self.assertEqual(result.returncode,0,result.stderr)
  with sandbox() as c:self.assertEqual(c.execute('SELECT count(*) FROM control_sql.migraciones').fetchone()[0],11)
 def test_05_integridad_archivos(self):
  with tempfile.TemporaryDirectory() as temp:
   dest=Path(temp)/'paquete';shutil.copytree(ROOT,dest,ignore=shutil.ignore_patterns('resultados.json','informe_pruebas.md'))
   p=dest/'migrations/0001_inicial/60_datos_base.sql';p.write_text(p.read_text()+'\n-- cambio indebido\n')
   result=subprocess.run([sys.executable,dest/'aplicar.py'],text=True,capture_output=True)
   self.assertNotEqual(result.returncode,0);self.assertIn('Integridad inválida',result.stderr)
 def test_06_saldo_negativo(self):
  with sandbox() as c:
   with self.assertRaises(psycopg.errors.CheckViolation):
    c.execute('UPDATE criterika.estados_jugador SET gemas_saldo=-1 WHERE cuenta_id=%s',(PLAYER,))
 def test_07_vidas_seis(self):
  with sandbox() as c:
   with self.assertRaises(psycopg.errors.CheckViolation):c.execute('UPDATE criterika.estados_jugador SET vidas_totales=6 WHERE cuenta_id=%s',(PLAYER,))
 def test_08_vidas_sin_reloj(self):
  with sandbox() as c:
   with self.assertRaises(psycopg.errors.CheckViolation):c.execute('UPDATE criterika.estados_jugador SET vidas_totales=4,proxima_regeneracion_en=NULL WHERE cuenta_id=%s',(PLAYER,))
 def test_09_cuarto_admin(self):
  with sandbox() as c:
   with self.assertRaises(psycopg.errors.CheckViolation):
    c.execute("INSERT INTO criterika.cuentas(rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre) VALUES('ADMINISTRADOR','cuarto@example.invalid','cuarto@example.invalid','$argon2id$PRUEBA_NO_AUTENTICABLE','Cuarto ficticio')")
 def test_10_rol_inmutable(self):
  with sandbox() as c:
   with self.assertRaises(psycopg.errors.ObjectNotInPrerequisiteState):c.execute("UPDATE criterika.cuentas SET rol='ADMINISTRADOR' WHERE id=%s",(PLAYER,))
 def test_11_admin_sin_juego(self):
  with sandbox() as c:
   with self.assertRaises(psycopg.errors.CheckViolation):c.execute('INSERT INTO criterika.estados_jugador(cuenta_id) VALUES(%s)',(ADMIN,))
 def test_12_escritura_otro_titular(self):
  with sandbox('JUGADOR',PLAYER,True) as c:
   with self.assertRaises(psycopg.errors.InsufficientPrivilege):c.execute("UPDATE criterika.cuentas SET nombre='Nombre ajeno' WHERE id=%s",(OTHER,))
 def test_13_un_intento_activo(self):
  with sandbox() as c:
   new_attempt(c)
   with self.assertRaises(psycopg.errors.UniqueViolation):new_attempt(c)
 def test_14_cuarta_ejecucion(self):
  with sandbox() as c:
   activity=c.execute('SELECT id FROM criterika.actividades_intento WHERE intento_id=%s LIMIT 1',(ATTEMPT,)).fetchone()[0]
   with self.assertRaises(psycopg.errors.CheckViolation):
    c.execute("INSERT INTO criterika.ejecuciones_actividad(actividad_intento_id,intento_id,numero,estado,estado_juego) VALUES(%s,%s,4,'EN_CURSO','{}')",(activity,ATTEMPT))
 def test_15_aprobacion_otro_jugador(self):
  with sandbox() as c:
   with self.assertRaises(psycopg.errors.ForeignKeyViolation):
    c.execute('INSERT INTO criterika.aprobaciones_nivel(jugador_id,nivel_id,intento_origen_id,gemas_otorgadas,xp_otorgada) VALUES(%s,%s,%s,150,100)',(OTHER,LEVEL,ATTEMPT))
 def test_16_posicion_de_revision(self):
  with sandbox() as c:
   attempt=new_attempt(c)
   with self.assertRaises(psycopg.errors.ForeignKeyViolation):
    c.execute("INSERT INTO criterika.actividades_intento(intento_id,revision_id,actividad_id,posicion_inicial,estado,orden_pendiente) VALUES(%s,%s,%s,2,'PENDIENTE',1)",(attempt,REV,uid(201)))
 def test_17_movimiento_faltante(self):
  with sandbox() as c:
   c.execute("INSERT INTO criterika.compras_vidas(jugador_id,paquete,vidas_entregadas,gemas_gastadas) VALUES(%s,'VIDA_1',1,100)",(PLAYER,))
   with self.assertRaises(psycopg.errors.CheckViolation):c.execute('SET CONSTRAINTS ALL IMMEDIATE')
 def test_18_movimiento_importe_erroneo(self):
  with sandbox() as c:
   purchase=c.execute("INSERT INTO criterika.compras_vidas(jugador_id,paquete,vidas_entregadas,gemas_gastadas) VALUES(%s,'VIDA_1',1,100) RETURNING id",(PLAYER,)).fetchone()[0]
   c.execute("INSERT INTO criterika.movimientos_gemas(jugador_id,tipo,cantidad,saldo_posterior,compra_vidas_id) VALUES(%s,'COMPRA_VIDAS',-99,0,%s)",(PLAYER,purchase))
   with self.assertRaises(psycopg.errors.CheckViolation):c.execute('SET CONSTRAINTS ALL IMMEDIATE')
 def test_19_movimiento_otro_propietario(self):
  with sandbox() as c:
   purchase=c.execute("INSERT INTO criterika.compras_vidas(jugador_id,paquete,vidas_entregadas,gemas_gastadas) VALUES(%s,'VIDA_1',1,100) RETURNING id",(PLAYER,)).fetchone()[0]
   with self.assertRaises(psycopg.errors.ForeignKeyViolation):
    c.execute("INSERT INTO criterika.movimientos_gemas(jugador_id,tipo,cantidad,saldo_posterior,compra_vidas_id) VALUES(%s,'COMPRA_VIDAS',-100,0,%s)",(OTHER,purchase))
 def test_20_auditoria_automatica(self):
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   before=c.execute('SELECT count(*) FROM criterika.eventos_auditoria').fetchone()[0]
   c.execute("UPDATE criterika.unidades SET nombre='Nombre privado no debe copiarse' WHERE id=%s",(UNIT,))
   self.assertEqual(c.execute('SELECT count(*) FROM criterika.eventos_auditoria').fetchone()[0],before+1)
   row=c.execute("SELECT administrador_id,cambios_permitidos FROM criterika.eventos_auditoria WHERE recurso_id=%s ORDER BY ocurrido_en DESC LIMIT 1",(UNIT,)).fetchone()
   self.assertEqual(row[0],ADMIN);self.assertNotIn('Nombre privado',json.dumps(row[1]));self.assertIn('nombre',json.dumps(row[1]))
 def test_21_bitacora_no_editable(self):
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   with self.assertRaises(psycopg.errors.InsufficientPrivilege):c.execute('DELETE FROM criterika.eventos_auditoria')
 def test_22_contexto_mantenimiento_falso(self):
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   with self.assertRaises(psycopg.errors.InsufficientPrivilege):
    c.execute("SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,%s,NULL)",(uuid.uuid4(),))
 def test_23_estructura_fijada(self):
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   with self.assertRaises(psycopg.errors.ObjectNotInPrerequisiteState):c.execute('UPDATE criterika.unidades SET orden=99 WHERE id=%s',(UNIT,))
 def test_24_terminal_inmutable(self):
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   with self.assertRaises(psycopg.errors.ObjectNotInPrerequisiteState):c.execute("UPDATE criterika.intentos_nivel SET estado='FALLIDO',motivo_finalizacion='TERCER_FALLO' WHERE id=%s",(ATTEMPT,))
 def test_25_revision_inmutable(self):
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   with self.assertRaises(psycopg.errors.ObjectNotInPrerequisiteState):c.execute("UPDATE criterika.revisiones_nivel SET nombre_publicado='Cambio' WHERE id=%s",(REV,))
 def test_26_revision_incompleta(self):
  with sandbox() as c:
   c.execute("INSERT INTO criterika.revisiones_nivel(nivel_id,numero,nombre_publicado) VALUES(%s,2,'Incompleta')",(LEVEL,))
   with self.assertRaises(psycopg.errors.CheckViolation):c.execute('SET CONSTRAINTS ALL IMMEDIATE')
 def test_27_avatar_ajeno(self):
  with sandbox() as c:
   media=c.execute("INSERT INTO criterika.archivos(clave_objeto,uso,propietario_cuenta_id,tipo_contenido,bytes,sha256,estado) VALUES(%s,'AVATAR',%s,'image/png',100,%s,'ACTIVO') RETURNING id",(str(uuid.uuid4()),OTHER,b'a'*32)).fetchone()[0]
   with self.assertRaises(psycopg.errors.ForeignKeyViolation):c.execute('UPDATE criterika.cuentas SET avatar_archivo_id=%s WHERE id=%s',(media,PLAYER))
 def test_28_auditoria_fallida_revierte_cambio(self):
  with connect() as root:
   original=root.execute('SELECT nombre FROM criterika.unidades WHERE id=%s',(UNIT,)).fetchone()[0]
   root.execute('ALTER TABLE criterika.eventos_auditoria ADD CONSTRAINT prueba_fallo_auditoria CHECK(false) NOT VALID')
  try:
   with self.assertRaises(psycopg.errors.CheckViolation):
    with connect() as c:
     c.execute('SET LOCAL ROLE criterika_app');context(c,'ADMINISTRADOR',ADMIN)
     c.execute("UPDATE criterika.unidades SET nombre='No debe confirmarse' WHERE id=%s",(UNIT,))
   with connect() as c:self.assertEqual(c.execute('SELECT nombre FROM criterika.unidades WHERE id=%s',(UNIT,)).fetchone()[0],original)
  finally:
   with connect() as c:c.execute('ALTER TABLE criterika.eventos_auditoria DROP CONSTRAINT prueba_fallo_auditoria')
 def test_29_concurrencia_compras(self):
  player=create_player(600,2);barrier=threading.Barrier(2)
  def purchase():
   with connect() as c:
    c.execute('SET LOCAL ROLE criterika_app');context(c,'JUGADOR',player);barrier.wait(timeout=10)
    balance,lives=c.execute('SELECT gemas_saldo,vidas_totales FROM criterika.estados_jugador WHERE cuenta_id=%s FOR UPDATE',(player,)).fetchone()
    if lives+3>5:return 'LIMITE_VIDAS'
    ident=c.execute("INSERT INTO criterika.compras_vidas(jugador_id,paquete,vidas_entregadas,gemas_gastadas) VALUES(%s,'VIDAS_3',3,150) RETURNING id",(player,)).fetchone()[0]
    c.execute("INSERT INTO criterika.movimientos_gemas(jugador_id,tipo,cantidad,saldo_posterior,compra_vidas_id) VALUES(%s,'COMPRA_VIDAS',-150,%s,%s)",(player,balance-150,ident))
    c.execute('UPDATE criterika.estados_jugador SET gemas_saldo=%s,vidas_totales=5,proxima_regeneracion_en=NULL WHERE cuenta_id=%s',(balance-150,player))
    return 'OK'
  with ThreadPoolExecutor(max_workers=2) as pool:out=list(pool.map(lambda _:purchase(),range(2)))
  self.assertCountEqual(out,['OK','LIMITE_VIDAS'])
  with connect() as c:self.assertEqual(c.execute('SELECT gemas_saldo,vidas_totales FROM criterika.estados_jugador WHERE cuenta_id=%s',(player,)).fetchone(),(450,5))
 def test_30_concurrencia_primera_aprobacion(self):
  player=create_player();barrier=threading.Barrier(2)
  with connect() as c:context(c);attempt=new_attempt(c,player,True)
  def award():
   with connect() as c:
    c.execute('SET LOCAL ROLE criterika_app');context(c,'JUGADOR',player);barrier.wait(timeout=10)
    balance,xp=c.execute('SELECT gemas_saldo,xp_total FROM criterika.estados_jugador WHERE cuenta_id=%s FOR UPDATE',(player,)).fetchone()
    exists=c.execute('SELECT id FROM criterika.aprobaciones_nivel WHERE jugador_id=%s AND nivel_id=%s',(player,LEVEL)).fetchone()
    if exists:return 'EXISTENTE'
    approval=c.execute('INSERT INTO criterika.aprobaciones_nivel(jugador_id,nivel_id,intento_origen_id,gemas_otorgadas,xp_otorgada) VALUES(%s,%s,%s,150,100) RETURNING id',(player,LEVEL,attempt)).fetchone()[0]
    c.execute("INSERT INTO criterika.movimientos_gemas(jugador_id,tipo,cantidad,saldo_posterior,aprobacion_id) VALUES(%s,'RECOMPENSA_NIVEL',150,%s,%s)",(player,balance+150,approval))
    c.execute('UPDATE criterika.estados_jugador SET gemas_saldo=%s,xp_total=%s WHERE cuenta_id=%s',(balance+150,xp+100,player))
    return 'OK'
  with ThreadPoolExecutor(max_workers=2) as pool:out=list(pool.map(lambda _:award(),range(2)))
  self.assertCountEqual(out,['OK','EXISTENTE'])
  with connect() as c:self.assertEqual(c.execute('SELECT gemas_saldo,xp_total FROM criterika.estados_jugador WHERE cuenta_id=%s',(player,)).fetchone(),(150,100))

 def test_31_instalacion_fallida_es_atomica(self):
  dbname='criterika_prueba_fallo_'+uuid.uuid4().hex[:12]
  with connect(autocommit=True) as c:c.execute(sql.SQL('CREATE DATABASE {}').format(sql.Identifier(dbname)))
  try:
   with tempfile.TemporaryDirectory() as temp:
    dest=Path(temp)/'paquete';shutil.copytree(ROOT,dest,ignore=shutil.ignore_patterns('resultados.json','informe_pruebas.md'))
    p=dest/'migrations/0001_inicial/60_datos_base.sql';p.write_text(p.read_text()+'\nSELECT 1/0; -- fallo de prueba al final de la instalación\n')
    mpath=dest/'migrations/0001_inicial/manifest.json';m=json.loads(mpath.read_text())
    for item in m['files']:item['sha256']=hashlib.sha256((dest/item['path']).read_bytes()).hexdigest()
    m['checksum']=hashlib.sha256(json.dumps(m['files'],sort_keys=True,separators=(',',':')).encode()).hexdigest();mpath.write_text(json.dumps(m))
    result=subprocess.run([sys.executable,dest/'aplicar.py'],env={**os.environ,'PGDATABASE':dbname},text=True,capture_output=True)
    self.assertNotEqual(result.returncode,0)
   with connect(dbname=dbname) as c:
    self.assertIsNone(c.execute("SELECT to_regnamespace('criterika')").fetchone()[0])
    self.assertEqual(c.execute('SELECT count(*) FROM control_sql.migraciones').fetchone()[0],0)
  finally:
   with connect(autocommit=True) as c:c.execute(sql.SQL('DROP DATABASE {}').format(sql.Identifier(dbname)))

 def test_32_contexto_inventado(self):
  with sandbox('JUGADOR',PLAYER,True) as c:
   c.execute("SELECT set_config('criterika.actor_tipo','INVENTADO',true)")
   with self.assertRaises(psycopg.errors.InsufficientPrivilege):c.execute("UPDATE criterika.cuentas SET nombre='No autorizado' WHERE id=%s",(PLAYER,))

 def test_33_primera_aprobacion_requiere_resultado(self):
  with sandbox() as c:
   attempt=new_attempt(c)
   approval=c.execute('INSERT INTO criterika.aprobaciones_nivel(jugador_id,nivel_id,intento_origen_id,gemas_otorgadas,xp_otorgada) VALUES(%s,%s,%s,150,100) RETURNING id',(PLAYER,LEVEL,attempt)).fetchone()[0]
   c.execute("INSERT INTO criterika.movimientos_gemas(jugador_id,tipo,cantidad,saldo_posterior,aprobacion_id) VALUES(%s,'RECOMPENSA_NIVEL',150,150,%s)",(PLAYER,approval))
   with self.assertRaises(psycopg.errors.CheckViolation):c.execute('SET CONSTRAINTS ALL IMMEDIATE')

 def test_34_auditoria_titular_indirecto(self):
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   attempt=new_attempt(c)
   resource=c.execute("INSERT INTO criterika.actividades_intento(intento_id,revision_id,actividad_id,posicion_inicial,estado,orden_pendiente) VALUES(%s,%s,%s,1,'PENDIENTE',1) RETURNING id",(attempt,REV,uid(201))).fetchone()[0]
   self.assertEqual(c.execute('SELECT count(*) FROM criterika.eventos_auditoria e JOIN criterika.auditoria_sujetos s ON s.evento_id=e.id WHERE e.recurso_id=%s AND s.cuenta_id=%s',(resource,PLAYER)).fetchone()[0],1)

 # --- Migración 0002: auditoría de la rectificación propia del perfil ---
 @staticmethod
 def package(dest,only_first=False,upto=None):
  """Paquete equivalente a una versión anterior: solo registra y aplica hasta `upto` (por defecto todas)."""
  upto='0001' if only_first else upto
  shutil.copytree(ROOT,dest,ignore=shutil.ignore_patterns('resultados.json','informe_pruebas.md'))
  if upto is None:return
  py=dest/'aplicar.py';text=py.read_text()
  script=dest/'aplicar.sql';sql_text=script.read_text()
  import ast,re
  match=re.search(r"^versions=(.+)$",text,re.M)
  versions=ast.literal_eval(match.group(1))
  kept={key:value for key,value in versions.items() if key<=upto}
  text=text[:match.start(1)]+repr(kept)+text[match.end(1):]
  removed=sorted(key for key in versions if key>upto)
  if removed:
   sql_text=sql_text.split(f"SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='{removed[0]}')")[0]+"SELECT pg_advisory_unlock(763151,1000);\n"
  py.write_text(text);script.write_text(sql_text)
 @staticmethod
 def reseal(dest,folder):
  mpath=dest/folder/'manifest.json';m=json.loads(mpath.read_text())
  for item in m['files']:item['sha256']=hashlib.sha256((dest/item['path']).read_bytes()).hexdigest()
  m['checksum']=hashlib.sha256(json.dumps(m['files'],sort_keys=True,separators=(',',':')).encode()).hexdigest();mpath.write_text(json.dumps(m))
 @staticmethod
 def install(dest,dbname):
  return subprocess.run([sys.executable,dest/'aplicar.py'],env={**os.environ,'PGDATABASE':dbname},text=True,capture_output=True)
 @contextmanager
 def temporary_database(self):
  dbname='criterika_prueba_mig_'+uuid.uuid4().hex[:12]
  with connect(autocommit=True) as c:c.execute(sql.SQL('CREATE DATABASE {}').format(sql.Identifier(dbname)))
  try:yield dbname
  finally:
   with connect(autocommit=True) as c:c.execute(sql.SQL('DROP DATABASE {}').format(sql.Identifier(dbname)))
 def actor_types(self,dbname):
  with connect(dbname=dbname) as c:
   return c.execute("SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname='ck_eventos_auditoria_actor_tipo'").fetchone()[0]
 def versions(self,dbname):
  with connect(dbname=dbname) as c:return [r[0] for r in c.execute('SELECT version FROM control_sql.migraciones ORDER BY version').fetchall()]

 def test_35_actualizacion_desde_0001_y_reaplicacion(self):
  with self.temporary_database() as dbname, tempfile.TemporaryDirectory() as temp:
   old=Path(temp)/'anterior';self.package(old,only_first=True)
   first=self.install(old,dbname);self.assertEqual(first.returncode,0,first.stderr)
   self.assertEqual(self.versions(dbname),['0001'])
   self.assertNotIn('JUGADOR',self.actor_types(dbname))
   new=Path(temp)/'actual';self.package(new)
   upgrade=self.install(new,dbname);self.assertEqual(upgrade.returncode,0,upgrade.stderr)
   self.assertEqual(self.versions(dbname),['0001','0002','0003','0004','0005','0006','0007','0008','0009','0010','0011'])
   self.assertIn('JUGADOR',self.actor_types(dbname))
   again=self.install(new,dbname);self.assertEqual(again.returncode,0,again.stderr)
   self.assertIn('Migracion 0002 ya aplicada',again.stdout);self.assertEqual(self.versions(dbname),['0001','0002','0003','0004','0005','0006','0007','0008','0009','0010','0011'])
   with connect(dbname=dbname) as c:
    self.assertEqual(c.execute("SELECT count(*) FROM pg_tables WHERE schemaname='criterika'").fetchone()[0],54)
    self.assertEqual(c.execute("SELECT count(*) FROM pg_trigger WHERE tgname='z_auditoria_rectificacion'").fetchone()[0],1)

 def test_36_instalacion_nueva_registra_todas_las_versiones(self):
  with self.temporary_database() as dbname, tempfile.TemporaryDirectory() as temp:
   dest=Path(temp)/'paquete';self.package(dest)
   result=self.install(dest,dbname);self.assertEqual(result.returncode,0,result.stderr)
   self.assertEqual(self.versions(dbname),['0001','0002','0003','0004','0005','0006','0007','0008','0009','0010','0011'])

 def test_37_0002_alterada_se_rechaza_antes_y_despues_de_aplicarse(self):
  with tempfile.TemporaryDirectory() as temp:
   dest=Path(temp)/'paquete';self.package(dest)
   p=dest/'migrations/0002_auditoria_rectificacion_perfil/10_rectificacion_perfil.sql';p.write_text(p.read_text()+'\n-- cambio indebido\n')
   result=subprocess.run([sys.executable,dest/'aplicar.py'],text=True,capture_output=True)
   self.assertNotEqual(result.returncode,0);self.assertIn('Integridad inválida',result.stderr)
   # Con el manifiesto recalculado el archivo es coherente, pero la versión ya registrada tiene otra huella.
   self.reseal(dest,'migrations/0002_auditoria_rectificacion_perfil')
   result=subprocess.run([sys.executable,dest/'aplicar.py'],text=True,capture_output=True)
   self.assertNotEqual(result.returncode,0);self.assertIn('Migracion aplicada modificada',result.stderr)

 def test_38_fallo_en_0002_revierte_y_conserva_0001(self):
  with self.temporary_database() as dbname, tempfile.TemporaryDirectory() as temp:
   old=Path(temp)/'anterior';self.package(old,only_first=True)
   self.assertEqual(self.install(old,dbname).returncode,0)
   bad=Path(temp)/'defectuoso';self.package(bad)
   p=bad/'migrations/0002_auditoria_rectificacion_perfil/10_rectificacion_perfil.sql';p.write_text(p.read_text()+'\nSELECT 1/0; -- fallo de prueba al final de 0002\n')
   self.reseal(bad,'migrations/0002_auditoria_rectificacion_perfil')
   result=self.install(bad,dbname);self.assertNotEqual(result.returncode,0)
   self.assertEqual(self.versions(dbname),['0001'])
   self.assertNotIn('JUGADOR',self.actor_types(dbname))
   with connect(dbname=dbname) as c:
    self.assertEqual(c.execute("SELECT count(*) FROM pg_trigger WHERE tgname='z_auditoria_rectificacion'").fetchone()[0],0)
    self.assertEqual(c.execute("SELECT count(*) FROM pg_proc WHERE proname='auditar_rectificacion_perfil'").fetchone()[0],0)

 def test_39_rectificacion_propia_en_sql(self):
  with sandbox('JUGADOR',PLAYER,True) as c:
   c.execute("UPDATE criterika.cuentas SET nombre='Nombre nuevo',version=version+1 WHERE id=%s",(PLAYER,))
   rows=c.execute("SELECT e.actor_tipo,e.administrador_id,e.accion,e.recurso_id,s.cuenta_id FROM criterika.eventos_auditoria e JOIN criterika.auditoria_sujetos s ON s.evento_id=e.id WHERE e.recurso_id=%s AND e.actor_tipo='JUGADOR'",(PLAYER,)).fetchall()
   self.assertEqual(rows,[('JUGADOR',None,'UPDATE',PLAYER,PLAYER)])
  with sandbox('JUGADOR',PLAYER,True) as c:
   with self.assertRaises(psycopg.errors.InsufficientPrivilege):
    c.execute("UPDATE criterika.cuentas SET nombre='Ajeno',version=version+1 WHERE id=%s",(OTHER,))
  with sandbox('JUGADOR',PLAYER,True) as c:
   with self.assertRaises(psycopg.errors.InsufficientPrivilege):
    c.execute("INSERT INTO criterika.eventos_auditoria(actor_tipo,accion,recurso_tipo,recurso_id,cambios_permitidos,request_id,resultado,expira_en) VALUES('JUGADOR','UPDATE','cuentas',%s,'[]',gen_random_uuid(),'CONFIRMADO',now()+interval '1 day')",(PLAYER,))
  with sandbox() as c:
   with self.assertRaises(psycopg.errors.CheckViolation):
    c.execute("INSERT INTO criterika.eventos_auditoria(actor_tipo,accion,recurso_tipo,recurso_id,cambios_permitidos,request_id,resultado,expira_en) VALUES('JUGADOR','DELETE','otra',%s,'[]',gen_random_uuid(),'CONFIRMADO',now()+interval '1 day')",(PLAYER,))

 # --- Migración 0003: propietario técnico de la función de auditoría del perfil ---
 def function_state(self,dbname):
  with connect(dbname=dbname) as c:
   return c.execute("""SELECT pg_get_userbyid(p.proowner),p.prosecdef,p.proconfig,p.proacl::text,
     (SELECT rolsuper FROM pg_roles WHERE oid=p.proowner)
     FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname='criterika' AND p.proname='auditar_rectificacion_perfil'""").fetchone()
 def check_function(self,dbname):
  owner,secdef,config,acl,superuser=self.function_state(dbname)
  self.assertEqual(owner,'criterika_owner');self.assertTrue(secdef);self.assertFalse(superuser)
  self.assertTrue(any(item.startswith('search_path=') for item in config))
  self.assertFalse(any(entry.startswith('=') for entry in (acl or '{}').strip('{}').split(',')))

 def test_40_instalacion_nueva_deja_la_funcion_con_el_propietario_tecnico(self):
  with self.temporary_database() as dbname, tempfile.TemporaryDirectory() as temp:
   dest=Path(temp)/'paquete';self.package(dest)
   result=self.install(dest,dbname);self.assertEqual(result.returncode,0,result.stderr)
   self.check_function(dbname)
   with connect(dbname=dbname) as c:
    self.assertEqual(c.execute("SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE proname='auditar_cambio'").fetchone()[0],'criterika_owner')
    self.assertEqual(c.execute("SELECT count(*) FROM pg_tables WHERE schemaname='criterika'").fetchone()[0],54)

 def test_41_actualizacion_desde_0002_corrige_el_propietario_sin_perder_eventos(self):
  with self.temporary_database() as dbname, tempfile.TemporaryDirectory() as temp:
   old=Path(temp)/'anterior';self.package(old,upto='0002')
   self.assertEqual(self.install(old,dbname).returncode,0)
   self.assertEqual(self.versions(dbname),['0001','0002'])
   before_owner=self.function_state(dbname)
   # El operador que aplica no es el propietario técnico: esta es la regresión original.
   self.assertNotEqual(before_owner[0],'criterika_owner')
   event=uid(900)
   with connect(dbname=dbname) as c:
    c.execute("INSERT INTO criterika.eventos_auditoria(id,actor_tipo,accion,recurso_tipo,recurso_id,cambios_permitidos,request_id,resultado,expira_en) VALUES(%s,'SISTEMA','UPDATE','cuentas',%s,'[]',gen_random_uuid(),'CONFIRMADO',now()+interval '1 day')",(event,uid(901)))
   new=Path(temp)/'actual';self.package(new)
   upgrade=self.install(new,dbname);self.assertEqual(upgrade.returncode,0,upgrade.stderr)
   self.assertEqual(self.versions(dbname),['0001','0002','0003','0004','0005','0006','0007','0008','0009','0010','0011'])
   self.check_function(dbname)
   with connect(dbname=dbname) as c:
    self.assertEqual(c.execute('SELECT count(*) FROM criterika.eventos_auditoria WHERE id=%s',(event,)).fetchone()[0],1)
    self.assertEqual(c.execute('SELECT count(*) FROM criterika.cuentas').fetchone()[0],0)
    self.assertEqual(c.execute("SELECT count(*) FROM pg_trigger WHERE tgname='z_auditoria_rectificacion'").fetchone()[0],1)
   again=self.install(new,dbname);self.assertEqual(again.returncode,0,again.stderr)
   self.assertIn('Migracion 0003 ya aplicada',again.stdout);self.assertEqual(self.versions(dbname),['0001','0002','0003','0004','0005','0006','0007','0008','0009','0010','0011'])
   self.check_function(dbname)

 def test_42_0003_alterada_se_rechaza_y_un_fallo_la_revierte(self):
  with tempfile.TemporaryDirectory() as temp:
   dest=Path(temp)/'paquete';self.package(dest)
   p=dest/'migrations/0003_propietario_auditoria_perfil/00_propietario_funcion.sql';p.write_text(p.read_text()+'\n-- cambio indebido\n')
   result=subprocess.run([sys.executable,dest/'aplicar.py'],text=True,capture_output=True)
   self.assertNotEqual(result.returncode,0);self.assertIn('Integridad inválida',result.stderr)
   self.reseal(dest,'migrations/0003_propietario_auditoria_perfil')
   result=subprocess.run([sys.executable,dest/'aplicar.py'],text=True,capture_output=True)
   self.assertNotEqual(result.returncode,0);self.assertIn('Migracion aplicada modificada',result.stderr)
  with self.temporary_database() as dbname, tempfile.TemporaryDirectory() as temp:
   old=Path(temp)/'anterior';self.package(old,upto='0002');self.assertEqual(self.install(old,dbname).returncode,0)
   bad=Path(temp)/'defectuoso';self.package(bad)
   p=bad/'migrations/0003_propietario_auditoria_perfil/00_propietario_funcion.sql';p.write_text(p.read_text()+'\nSELECT 1/0;\n')
   self.reseal(bad,'migrations/0003_propietario_auditoria_perfil')
   self.assertNotEqual(self.install(bad,dbname).returncode,0)
   self.assertEqual(self.versions(dbname),['0001','0002'])
   self.assertNotEqual(self.function_state(dbname)[0],'criterika_owner')

 def test_43_marcas_de_idempotencia_vencida_sin_referencias_y_con_plazo_maximo(self):
  insert="INSERT INTO criterika.marcas_idempotencia_vencida(marca_hash,huella_solicitud,sujeto_hash,publica,creada_en,conservar_hasta) VALUES (sha256('a'::bytea),sha256('b'::bytea),NULL,%s,now(),%s)"
  late=__import__('datetime').datetime.now(__import__('datetime').timezone.utc)
  with sandbox() as c:
   self.assertEqual(c.execute("SELECT count(*) FROM pg_constraint WHERE conrelid='criterika.marcas_idempotencia_vencida'::regclass AND contype='f'").fetchone()[0],0)
   c.execute(insert,(False,late+__import__('datetime').timedelta(days=30)))
   self.assertEqual(c.execute('SELECT count(*) FROM criterika.marcas_idempotencia_vencida').fetchone()[0],1)
  for publica,until in ((False,late+__import__('datetime').timedelta(days=31)),(False,late),(False,None),(True,late+__import__('datetime').timedelta(days=1))):
   with self.assertRaises(psycopg.errors.CheckViolation):
    with sandbox() as c:c.execute(insert,(publica,until))
  with sandbox() as c:
   c.execute(insert,(True,None))
   self.assertEqual(c.execute("SELECT count(*) FROM criterika.marcas_idempotencia_vencida WHERE publica AND conservar_hasta IS NULL").fetchone()[0],1)
   self.assertFalse(c.execute("SELECT has_table_privilege('public','criterika.marcas_idempotencia_vencida','SELECT')").fetchone()[0])
   self.assertTrue(c.execute("SELECT has_table_privilege('criterika_maintenance','criterika.marcas_idempotencia_vencida','DELETE')").fetchone()[0])

 def test_44_actualizacion_clasifica_todos_los_ambitos_publicos(self):
  public=['/api/v1/auth/sessions','/api/v1/auth/registrations','/api/v1/admin/auth/challenges','/api/v1/admin/auth/challenges/'+str(uid(600))+'/resend','/api/v1/admin/auth/challenges/'+str(uid(600))+'/verify','/api/v1/admin/auth/refresh']
  with self.temporary_database() as dbname, tempfile.TemporaryDirectory() as temp:
   old=Path(temp)/'anterior';self.package(old,upto='0003')
   self.assertEqual(self.install(old,dbname).returncode,0)
   with connect(dbname=dbname) as c:
    for route in public+['/api/v1/me']:
     c.execute("INSERT INTO criterika.controles_idempotencia(ambito_hash,metodo,ruta_normalizada,clave,huella_solicitud,estado,creado_en,expira_en) VALUES(sha256('scope'::bytea),'POST',%s,gen_random_uuid(),sha256('body'::bytea),'EN_PROCESO',now(),now()+interval '1 day')",(route,))
   new=Path(temp)/'actual';self.package(new)
   result=self.install(new,dbname);self.assertEqual(result.returncode,0,result.stderr)
   with connect(dbname=dbname) as c:
    rows=dict(c.execute('SELECT ruta_normalizada,ambito_publico FROM criterika.controles_idempotencia').fetchall())
    self.assertEqual(rows,{**{route:True for route in public},'/api/v1/me':False})

 # --- Migración 0011: registro del acceso administrativo a datos personales ---
 FN="criterika.registrar_acceso_datos_personales"
 def access_events(self,c,player=PLAYER):
  return c.execute("SELECT count(*) FROM criterika.eventos_auditoria WHERE accion='ACCESO_DATOS_PERSONALES' AND recurso_id=%s",(player,)).fetchone()[0]
 def access_subjects(self,c):
  return c.execute("SELECT count(*) FROM criterika.auditoria_sujetos s JOIN criterika.eventos_auditoria e ON e.id=s.evento_id WHERE e.accion='ACCESO_DATOS_PERSONALES'").fetchone()[0]
 def rejected_access(self,c,error,player=PLAYER,request=None):
  """El rechazo no deja evento ni sujeto: la llamada corre en un punto de guardado."""
  before=(self.access_events(c,player),self.access_subjects(c))
  with self.assertRaises(error):
   with c.transaction():c.execute(f'SELECT {self.FN}(%s,%s)',(player,request))
  self.assertEqual((self.access_events(c,player),self.access_subjects(c)),before)
 def request_of(self,c,holder):
  c.execute('RESET ROLE')
  ident=c.execute("INSERT INTO criterika.solicitudes_privacidad(folio,titular_cuenta_id,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,limite_respuesta_en) VALUES(%s,%s,'Solicitante ficticio','solicitante@example.invalid','ACCESO','TODOS_MIS_DATOS','Descripción ficticia',now()+interval '20 days') RETURNING id",('F-'+uuid.uuid4().hex[:10],holder)).fetchone()[0]
  c.execute('SET LOCAL ROLE criterika_app');return ident

 def test_45_acceso_datos_personales_propietario_permisos_y_search_path(self):
  with sandbox() as c:
   owner,secdef,config,acl,superuser=c.execute("""SELECT pg_get_userbyid(p.proowner),p.prosecdef,p.proconfig,p.proacl::text,
    (SELECT rolsuper FROM pg_roles WHERE oid=p.proowner)
    FROM pg_proc p WHERE p.oid='criterika.registrar_acceso_datos_personales(uuid,uuid)'::regprocedure""").fetchone()
   self.assertEqual(owner,'criterika_owner');self.assertTrue(secdef);self.assertFalse(superuser)
   self.assertIn('search_path=pg_catalog, criterika, pg_temp',config)
   self.assertFalse(any(entry.startswith('=') for entry in (acl or '{}').strip('{}').split(',')))
   oid="'criterika.registrar_acceso_datos_personales(uuid,uuid)'::regprocedure"
   for role,expected in (('public',False),('criterika_app',True),('criterika_maintenance',False)):
    self.assertEqual(c.execute(f"SELECT has_function_privilege(%s,{oid},'EXECUTE')",(role,)).fetchone()[0],expected,role)

 def test_46_acceso_datos_personales_rechazos_no_dejan_evento_ni_sujeto(self):
  with sandbox('JUGADOR',PLAYER,True) as c:
   self.rejected_access(c,psycopg.errors.InsufficientPrivilege)
  with sandbox('SISTEMA',None,True) as c:
   self.rejected_access(c,psycopg.errors.InsufficientPrivilege)
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   c.execute("SELECT set_config('criterika.actor_id',%s,true)",(str(PLAYER),))
   self.rejected_access(c,psycopg.errors.InsufficientPrivilege)
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   for short in ('','corto'):
    c.execute("SELECT set_config('criterika.motivo',%s,true)",(short,))
    self.rejected_access(c,psycopg.errors.InvalidParameterValue)
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   c.execute("SELECT set_config('criterika.request_id','',true)")
   self.rejected_access(c,psycopg.errors.InvalidParameterValue)
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   self.rejected_access(c,psycopg.errors.NoDataFound,player=uuid.uuid4())
   self.rejected_access(c,psycopg.errors.NoDataFound,player=ADMIN)
  with sandbox('MANTENIMIENTO',None) as c:
   foreign=self.request_of(c,OTHER)
   context(c,'ADMINISTRADOR',ADMIN)
   self.rejected_access(c,psycopg.errors.InvalidParameterValue,request=foreign)
   self.rejected_access(c,psycopg.errors.InvalidParameterValue,request=uuid.uuid4())

 def test_47_acceso_datos_personales_exito_con_evento_minimo_y_sujeto_correcto(self):
  with sandbox('ADMINISTRADOR',ADMIN,True) as c:
   event=c.execute(f'SELECT {self.FN}(%s)',(PLAYER,)).fetchone()[0]
   row=c.execute("SELECT actor_tipo,administrador_id,accion,recurso_tipo,recurso_id,motivo,cambios_permitidos::text,resultado,request_id::text=current_setting('criterika.request_id') FROM criterika.eventos_auditoria WHERE id=%s",(event,)).fetchone()
   self.assertEqual(row,('ADMINISTRADOR',ADMIN,'ACCESO_DATOS_PERSONALES','cuentas',PLAYER,'Prueba automatizada de integridad y concurrencia.','[]','CONFIRMADO',True))
   self.assertEqual(c.execute('SELECT cuenta_id FROM criterika.auditoria_sujetos WHERE evento_id=%s',(event,)).fetchall(),[(PLAYER,)])
   text=str(c.execute('SELECT to_jsonb(e)::text FROM criterika.eventos_auditoria e WHERE id=%s',(event,)).fetchone()[0])
   self.assertNotRegex(text,r'Persona ficticia|Ejemplo|example\.invalid|2000-01-01|argon2')
   self.assertTrue(c.execute('SELECT expira_en>now()+interval \'170 days\' FROM criterika.eventos_auditoria WHERE id=%s',(event,)).fetchone()[0])
  with sandbox('MANTENIMIENTO',None) as c:
   own=self.request_of(c,PLAYER)
   context(c,'ADMINISTRADOR',ADMIN)
   event=c.execute(f'SELECT {self.FN}(%s,%s)',(PLAYER,own)).fetchone()[0]
   marker=c.execute('SELECT cambios_permitidos FROM criterika.eventos_auditoria WHERE id=%s',(event,)).fetchone()[0]
   self.assertEqual(marker,[{'campo':'solicitud_privacidad_id','anterior':None,'posterior':None}])
   self.assertNotIn(str(own),str(marker))

 def test_48_acceso_datos_personales_instalacion_actualizacion_y_rollback(self):
  with self.temporary_database() as dbname, tempfile.TemporaryDirectory() as temp:
   old=Path(temp)/'anterior';self.package(old,upto='0010')
   self.assertEqual(self.install(old,dbname).returncode,0)
   self.assertEqual(self.versions(dbname)[-1],'0010')
   with connect(dbname=dbname) as c:
    self.assertEqual(c.execute("SELECT count(*) FROM pg_proc WHERE proname='registrar_acceso_datos_personales'").fetchone()[0],0)
    c.execute("INSERT INTO criterika.eventos_auditoria(id,actor_tipo,accion,recurso_tipo,recurso_id,cambios_permitidos,request_id,resultado,expira_en) VALUES(%s,'SISTEMA','UPDATE','cuentas',%s,'[]',gen_random_uuid(),'CONFIRMADO',now()+interval '1 day')",(uid(910),uid(911)))
   bad=Path(temp)/'defectuoso';self.package(bad)
   p=bad/'migrations/0011_acceso_datos_personales/00_registro_acceso.sql';p.write_text(p.read_text()+'\nSELECT 1/0;\n')
   self.reseal(bad,'migrations/0011_acceso_datos_personales')
   self.assertNotEqual(self.install(bad,dbname).returncode,0)
   self.assertEqual(self.versions(dbname)[-1],'0010')
   with connect(dbname=dbname) as c:
    self.assertEqual(c.execute("SELECT count(*) FROM pg_proc WHERE proname='registrar_acceso_datos_personales'").fetchone()[0],0)
   new=Path(temp)/'actual';self.package(new)
   upgrade=self.install(new,dbname);self.assertEqual(upgrade.returncode,0,upgrade.stderr)
   self.assertEqual(self.versions(dbname)[-1],'0011')
   again=self.install(new,dbname);self.assertEqual(again.returncode,0,again.stderr)
   self.assertIn('Migracion 0011 ya aplicada',again.stdout);self.assertEqual(self.versions(dbname)[-1],'0011')
   with connect(dbname=dbname) as c:
    self.assertEqual(c.execute("SELECT count(*) FROM criterika.eventos_auditoria WHERE id=%s",(uid(910),)).fetchone()[0],1)
    self.assertEqual(c.execute("SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE proname='registrar_acceso_datos_personales'").fetchone()[0],'criterika_owner')
    self.assertEqual(c.execute("SELECT count(*) FROM pg_tables WHERE schemaname='criterika'").fetchone()[0],54)
  with self.temporary_database() as dbname, tempfile.TemporaryDirectory() as temp:
   dest=Path(temp)/'paquete';self.package(dest)
   result=self.install(dest,dbname);self.assertEqual(result.returncode,0,result.stderr)
   self.assertEqual(self.versions(dbname)[-1],'0011')
   with connect(dbname=dbname) as c:
    self.assertEqual(c.execute("SELECT count(*) FROM pg_proc WHERE proname='registrar_acceso_datos_personales'").fetchone()[0],1)

if __name__=='__main__':
 suite=unittest.defaultTestLoader.loadTestsFromTestCase(DatabaseTests)
 result=unittest.TextTestRunner(verbosity=2).run(suite)
 report={'pruebas':result.testsRun,'fallos':len(result.failures),'errores':len(result.errors),
 'base_datos':os.environ.get('PGDATABASE'),'alcance':'DDL, permisos, triggers y transacciones SQL de prueba; no backend HTTP, borrado externo ni infraestructura de producción.'}
 with connect() as c:report['postgresql']=c.execute('SELECT version()').fetchone()[0]
 (ROOT/'tests/resultados.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
 print(json.dumps(report,ensure_ascii=False,indent=2));sys.exit(0 if result.wasSuccessful() else 1)
