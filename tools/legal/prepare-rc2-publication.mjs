/** One-time local preparation of the reviewed rc2 package. No network or database access.
 * Requires the exact source hashes and an explicit operator acknowledgement.
 * Does not publish. The existing legal CLI must validate and authorize publication.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
const amendments = {
  "license": "## Uso del servicio y licencias del software\n\nEl acceso al servicio alojado de Criterika se ofrece para fines personales, académicos o pedagógicos sin fines de lucro, en dispositivos compatibles y conforme a estas condiciones. Podemos restringir o cancelar ese acceso por las causas y mediante los procedimientos previstos en este documento.\n\nEl uso del servicio no transmite la propiedad del software, las marcas ni los materiales de terceros. El código y los componentes distribuidos bajo licencias de software libre, de código abierto o de terceros conservan los permisos y condiciones de sus respectivas licencias, incluidos los avisos de autoría que deban preservarse. Estos términos no revocan ni reducen los permisos de uso, modificación, distribución o comercialización que una licencia aplicable conceda sobre el software correspondiente.\n\nNo se permite eludir controles de acceso para utilizar el servicio alojado sin autorización ni presentar como propio material cuya autoría corresponda a otra persona. Las restricciones de acceso al servicio no se interpretan como una prohibición general de estudiar o modificar código cuando la legislación o su licencia aplicable lo permitan.\n\nNo se permite extraer masivamente mediante scraping o automatizaciones las explicaciones, ejercicios, bancos de preguntas, ilustraciones o la organización del contenido de la aplicación para reproducir el servicio o explotarlo comercialmente. Esta restricción no confiere exclusividad sobre los textos normativos oficiales ni limita los usos que la ley permita expresamente.",
  "security": "El acceso remoto a la API se protege mediante HTTPS con TLS. Durante las pruebas locales, el acceso se limita al entorno de desarrollo autorizado. La conexión configurada con RDS utiliza TLS y validación del certificado del servidor. Almacenamos las contraseñas mediante hash y verificamos el correo durante el registro mediante un código. El acceso ordinario del jugador utiliza correo y contraseña; no se exige un código por correo en cada inicio de sesión del jugador. El acceso administrativo exige contraseña y código por correo.",
  "aws": "Utilizamos Amazon Web Services, mediante Amazon RDS con PostgreSQL en la región México (Central), para alojar la base de datos de Criterika. Allí se conserva la información de las cuentas, las aceptaciones legales y los registros educativos y de gamificación asociados a cada jugador. La API y los procesos de correo y mantenimiento del entorno remoto se ejecutan en Amazon EC2, con acceso restringido. El acceso público a la API se protege mediante HTTPS. El equipo también puede realizar pruebas locales en sus equipos de desarrollo con acceso restringido. Los archivos privados que correspondan a funciones habilitadas, como imágenes de perfil o documentos aportados para solicitudes de privacidad, se almacenan en Amazon S3, en la misma región y con acceso restringido.",
  "retention": "Los registros transaccionales de correo en Brevo se conservarán durante un mes desde cada evento. Su eliminación puede ejecutarse hasta 24 horas después de finalizar ese periodo. No se conservarán vistas previas del contenido de los correos nuevos. Las eliminaciones manuales de registros se procesan por lotes y pueden tardar hasta 72 horas en completarse.\n\nLos códigos y enlaces de autenticación o recuperación se invalidarán al usarse o vencer; sus valores invalidados se eliminarán de los almacenes operativos de Criterika como máximo en las 24 horas siguientes. La invalidación de un código o enlace no elimina por sí misma el correo recibido por su destinatario."
};
const once = function once(text,pattern,value){let matches=0;const result=text.replace(pattern,()=>{matches++;return value;});if(matches!==1)throw Error("No se reconoce un apartado; no se ha aprobado el paquete.");return result;};
const transform = function transform(text,type,data){
 text=once(text,/^Versión propuesta: 2026-11-28-rc2\.\r?$/m,"Versión: 2026-11-29.");
 text=once(text,/^Última actualización del borrador: [^\r\n]+\r?$/m,"Última actualización: 29 de noviembre de 2026.");
 if(type==="TERMINOS"){
  text=once(text,/^## Licencia de uso y restricciones del software\r?\n[\s\S]*?(?=^## Propiedad intelectual y usos académicos permitidos\r?$)/m,data.license+"\n\n");
 }else{
  text=once(text,/^Utilizamos Amazon Web Services,[^\r\n]*\r?$/m,data.aws);
  text=once(text,/(^## Medidas de seguridad y confidencialidad\r?\n\r?\n)[^\r\n]+/m,"## Medidas de seguridad y confidencialidad\n\n"+data.security);
  text=once(text,/^Los registros transaccionales de correo en Brevo[^\r\n]*\r?$/m,data.retention);
 }
 if(/^Versión propuesta:|^Última actualización del borrador:/m.test(text))throw Error("Persisten marcas de borrador.");
 return text;
};
const hash = value => createHash('sha256').update(value).digest('hex');
const expected = {
  TERMINOS: '3e3d7cf5a260d5bc2d74273a1415399c4cccb72f08bbae56e081fe90cdbbe8ae',
  AVISO_PRIVACIDAD: '3488f4ec2b07e08640b1b9a081fcc128d15b4e11006c51f80947a0a64b301385'
};
const reviewedPending = [
  "Habilitar y verificar HTTPS para el acceso remoto a la API con datos personales; las pruebas locales y TLS de RDS no lo acreditan.",
  "Implementar y comprobar las retenciones y la depuración de códigos, registros pendientes, sesiones, IP/aceptaciones, auditoría y datos de solicitudes; verificar acceso y conservación efectiva en Gmail.",
  "Controlar el máximo de las copias manuales y otras copias bajo responsabilidad del equipo, y probar una restauración que reaplique las eliminaciones antes de reabrir datos.",
  "Completar y comprobar la ejecución de privacidad, eliminación de cuentas e inactividad (24 meses y aviso de 30 días), con tratamiento de archivos/proveedores y evidencia de cierre."
];
try {
 const {values}=parseArgs({options:{bundle:{type:'string'},out:{type:'string'},'reviewed-operational':{type:'boolean',default:false}},strict:true});
 if(!values.bundle||!values.out||!values['reviewed-operational'])throw Error('Indicar --bundle, --out y --reviewed-operational después de revisar la evidencia operativa.');
 const bundlePath=realpathSync(values.bundle), folder=dirname(bundlePath), out=resolve(values.out);
 if(out===folder||existsSync(out))throw Error('La carpeta de salida debe ser nueva; los originales se conservan.');
 const original=JSON.parse(readFileSync(bundlePath,'utf8').replace(/^\uFEFF/,''));
 if(original.formato!==1||original.version!=='2026-11-28-rc2'||original.estado!=='BORRADOR')throw Error('Este preparador solo admite el paquete rc2 revisado.');
 if(JSON.stringify(original.pendientesRevision)!==JSON.stringify(reviewedPending))throw Error('Los pendientes cambiaron: revisar antes de aprobar.');
 if(!Array.isArray(original.documentos)||original.documentos.length!==2||new Set(original.documentos.map(d=>d.tipo)).size!==2)throw Error('Se requieren términos y aviso.');
 const purposes=original.finalidades;
 if(!Array.isArray(purposes)||purposes.length!==4||purposes.some(p=>p.necesaria!==true)||purposes.map(p=>p.id).sort().join(',')!=='aprendizaje,cuenta,gamificacion,seguridad_privacidad')throw Error('Revisar las finalidades; no se modifican automáticamente.');
 const files=[];
 for(const doc of original.documentos){
  if(!Object.hasOwn(expected,doc.tipo)||typeof doc.archivo!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(doc.archivo))throw Error('Documento no reconocido.');
  const file=realpathSync(join(folder,doc.archivo));
  if(dirname(file)!==folder)throw Error('Documento fuera de la carpeta del paquete.');
  const bytes=readFileSync(file), actual=hash(bytes);
  if(actual!==expected[doc.tipo]||doc.sha256!==actual)throw Error('Una huella cambió; conservar el archivo y revisar.');
  const input=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const content=transform(input,doc.tipo,amendments);
  const name=doc.tipo==='TERMINOS'?'CRITERIKA_TERMINOS_CONDICIONES_2026-11-29.md':'CRITERIKA_AVISO_PRIVACIDAD_2026-11-29.md';
  files.push({tipo:doc.tipo,archivo:name,sha256:hash(content),content});
 }
 const bundle={...original,estado:'APROBADO',version:'2026-11-29',pendientesRevision:[],documentos:files.map(({tipo,archivo,sha256})=>({tipo,archivo,sha256}))};
 // Only after all inputs have been checked do we create a separate private output.
 mkdirSync(out,{recursive:true,mode:0o700});
 for(const file of files)writeFileSync(join(out,file.archivo),file.content,{flag:'wx',mode:0o600});
 const name='CRITERIKA_CARGA_LEGAL_2026-11-29.json';
 writeFileSync(join(out,name),JSON.stringify(bundle,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log(JSON.stringify({status:'prepared',version:bundle.version,bundle:join(out,name),documents:bundle.documentos,published:false}));
} catch(error){
 console.error(JSON.stringify({status:'error',reason:error instanceof Error?error.message:'PREPARATION_FAILED'}));
 process.exitCode=1;
}
