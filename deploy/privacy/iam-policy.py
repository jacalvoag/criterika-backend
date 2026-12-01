"""Emit scoped IAM policy JSON; environment inputs are resource identifiers, never credentials."""
import json,os,re
required=['AWS_ACCOUNT_ID','AWS_REGION','PRIVACY_S3_BUCKET','PRIVACY_LEDGER_BUCKET','PRIVACY_BACKUP_EXPORT_BUCKET']
values={name:os.environ.get(name,'') for name in required}
if not re.fullmatch(r'\d{12}',values['AWS_ACCOUNT_ID']):raise SystemExit('AWS_ACCOUNT_ID inválido')
if not re.fullmatch(r'[a-z]{2}(?:-[a-z]+)+-\d',values['AWS_REGION']):raise SystemExit('AWS_REGION inválido')
for name in required[2:]:
 if not re.fullmatch(r'[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]',values[name]):raise SystemExit(name+' inválido')
if len(set(values[name] for name in required[2:]))!=3:raise SystemExit('Separar buckets de archivos, registro y respaldos')
data=values['PRIVACY_S3_BUCKET'];ledger=values['PRIVACY_LEDGER_BUCKET'];backups=values['PRIVACY_BACKUP_EXPORT_BUCKET'];region=values['AWS_REGION'];account=values['AWS_ACCOUNT_ID']
file_prefix=os.environ.get('PRIVACY_S3_PREFIX','privacy/');backup_prefix=os.environ.get('PRIVACY_BACKUP_EXPORT_PREFIX','backups/')
for prefix in [file_prefix,backup_prefix]:
 if not prefix.endswith('/') or '..' in prefix or '*' in prefix:raise SystemExit('Prefijo inválido')
def statement(actions,resources,condition=None):
 result={'Effect':'Allow','Action':actions,'Resource':resources}
 if condition:result['Condition']=condition
 return result
statements=[
 statement(['s3:GetBucketPublicAccessBlock','s3:GetEncryptionConfiguration','s3:GetBucketVersioning'],['arn:aws:s3:::'+b for b in [data,ledger,backups]]),
 statement(['s3:ListBucket','s3:ListBucketVersions'],['arn:aws:s3:::'+data],{'StringLike':{'s3:prefix':[file_prefix+'*']}}),
 statement(['s3:ListBucket','s3:ListBucketVersions'],['arn:aws:s3:::'+backups],{'StringLike':{'s3:prefix':[backup_prefix+'*']}}),
 statement(['s3:GetObject','s3:GetObjectVersion','s3:DeleteObject','s3:DeleteObjectVersion'],['arn:aws:s3:::'+data+'/'+file_prefix+'*','arn:aws:s3:::'+backups+'/'+backup_prefix+'*']),
 statement(['s3:GetObject','s3:PutObject'],['arn:aws:s3:::'+ledger+'/ledger/deletions-v1.json']),
 # Administrative content media (A6): create-only writes under <prefix>media/ of the files bucket; nothing else is writable there.
 statement(['s3:PutObject'],['arn:aws:s3:::'+data+'/'+file_prefix+'media/*']),
 # RDS describe APIs require *; no write privilege is inferred from metadata discovery.
 statement(['rds:DescribeDBInstances','rds:DescribeDBSnapshots','rds:DescribeDBSnapshotAttributes','rds:DescribeExportTasks'],['*']),
 statement(['rds:DeleteDBSnapshot'],['arn:aws:rds:'+region+':'+account+':snapshot:*'],{'StringEquals':{'aws:ResourceTag/criterika:backup-owner':'criterika'}}),
]
statements.extend([{'Effect':'Deny','Action':['s3:PutObject'],'Resource':['arn:aws:s3:::'+data+'/'+file_prefix+'media/*'],'Condition':{'Null':{'s3:if-none-match':'true'}}},{'Effect':'Deny','Action':['s3:DeleteObject','s3:DeleteObjectVersion'],'Resource':['arn:aws:s3:::'+ledger+'/ledger/deletions-v1.json']},{'Effect':'Deny','Action':['s3:PutObject'],'Resource':['arn:aws:s3:::'+ledger+'/ledger/deletions-v1.json'],'Condition':{'Null':{'s3:if-match':'true','s3:if-none-match':'true'}}},{'Effect':'Deny','Action':['s3:PutBucketVersioning'],'Resource':['arn:aws:s3:::'+ledger]}])
print(json.dumps({'Version':'2012-10-17','Statement':statements},indent=2))
