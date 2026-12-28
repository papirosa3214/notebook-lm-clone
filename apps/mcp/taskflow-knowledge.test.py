import os,sqlite3,tempfile,subprocess,json,pathlib,unittest
HELPER=pathlib.Path(__file__).with_name('taskflow-knowledge.py')
class Knowledge(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory()
  self.path=os.path.join(self.tmp.name,'db.sqlite')
  with sqlite3.connect(self.path) as c:
   c.executescript("""
   CREATE TABLE user_notes(id TEXT,title TEXT,content TEXT,search_text TEXT,updated_at TEXT,folder_id INTEGER);
   CREATE TABLE journal_folders(id INTEGER,name TEXT);
   CREATE TABLE task_events(kind TEXT,to_value TEXT);
   CREATE TABLE agentmemory_kb_datasets(id TEXT,name TEXT);
   CREATE TABLE agentmemory_kb_documents(id TEXT,dataset_id TEXT,name TEXT,content TEXT,created_at TEXT);
   CREATE TABLE knowledge_datasets(dataset_id TEXT,enabled INTEGER);
   INSERT INTO journal_folders VALUES (1,'Projects');
   INSERT INTO user_notes VALUES ('n','Технология','Протоколы исследования','Протоколы исследования','2026',1),('r','Отчёт','Протоколы','Протоколы','2026',1);
   INSERT INTO task_events VALUES ('role_result_report','r');
   INSERT INTO agentmemory_kb_datasets VALUES ('d','Документы'),('a','Артефакты чата');
   INSERT INTO knowledge_datasets VALUES ('d',1),('a',1);
   INSERT INTO agentmemory_kb_documents VALUES ('p','d','taskflow-n.md','Протоколы','2026'),('t','a','chat-artifact-x-html-0.html','Протоколы','2026'),('real','d','Справочник','Протоколы и факты','2026');
   """)
 def tearDown(self): self.tmp.cleanup()
 def call(self,op,**kw):
  p=subprocess.run(['python3',str(HELPER)],input=json.dumps({'op':op,**kw}),text=True,capture_output=True,check=True,env={**os.environ,'TASKFLOW_KNOWLEDGE_DB':self.path})
  return json.loads(p.stdout)
 def test_search_only_canonical(self):
  hits=self.call('search',kind='all',query='Протоколы',topK=10)['matches']
  self.assertEqual({x['id'] for x in hits},{'n'})
 def test_read_scoped(self):
  self.assertIsNone(self.call('read',kind='note',id='r',offset=0,limit=20))
  self.assertIsNone(self.call('read',kind='document',id='t',offset=0,limit=20))
  self.assertIsNone(self.call('read',kind='document',id='real',offset=0,limit=20))
  self.assertEqual(self.call('read',kind='note',id='n',offset=0,limit=9)['text'],'Протоколы')
if __name__=='__main__':unittest.main()
