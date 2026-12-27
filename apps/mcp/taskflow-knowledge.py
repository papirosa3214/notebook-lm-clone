"""Owner-only, read-only view over the canonical TaskFlow knowledge records.
No chat, tasks, memory index or logs. No model or external requests."""
import json, os, re, sqlite3, sys
from pathlib import Path

STOP={"что","как","это","для","или","при","все","его","она","the","and","for","про","где","когда"}
def words(q):
    return list(dict.fromkeys(w[:5] for w in re.findall(r"[^\W_]+",q.lower()) if len(w)>=3 and w not in STOP))[:20]
def plain(s):
    try:
        o=json.loads(s)
        if not isinstance(o,dict): return s
        def walk(v):
            if isinstance(v,dict):
                if v.get("type")=="text": return v.get("text","")
                return " ".join(walk(x) for x in v.get("content",[]))
            return ""
        return walk(o)
    except (ValueError,TypeError): return s or ""
def note_rows(c,id=None):
    return c.execute("""SELECT n.id,n.title,n.content,n.search_text,n.updated_at,f.name AS folder
      FROM user_notes n LEFT JOIN journal_folders f ON f.id=n.folder_id
      WHERE n.id NOT IN (SELECT to_value FROM task_events WHERE kind='role_result_report' AND to_value IS NOT NULL)"""+(' AND n.id=?' if id else ''),(id,) if id else ())
def doc_rows(c,id=None):
    return c.execute("""SELECT x.id,x.name AS title,x.content,d.name AS folder,x.created_at AS updated_at,x.dataset_id
      FROM agentmemory_kb_documents x JOIN agentmemory_kb_datasets d ON d.id=x.dataset_id
      LEFT JOIN knowledge_datasets r ON r.dataset_id=x.dataset_id
      WHERE COALESCE(r.enabled,1)=1
        AND NOT (d.name='Артефакты чата' AND x.name LIKE 'chat-artifact-%')
        AND NOT EXISTS (SELECT 1 FROM user_notes n WHERE x.name='taskflow-'||n.id||'.md')"""+(' AND x.id=?' if id else ''),(id,) if id else ())
def public(row,kind,text,start=0,size=700):
    out={"kind":kind,"id":row["id"],"title":row["title"],"folder":row["folder"],"updatedAt":row["updated_at"],"text":text[start:start+size]}
    if kind=="note": out["reference"]="note://"+row["id"]
    else: out["datasetId"]=row["dataset_id"];out["reference"]="/api/knowledge/documents/"+row["id"]+"?dataset_id="+row["dataset_id"]
    return out
def main():
    inp=json.load(sys.stdin)
    path=Path(os.environ.get("TASKFLOW_KNOWLEDGE_DB",str(Path.home()/".local/share/taskflow/data/taskflow.db"))).resolve()
    c=sqlite3.connect(path.as_uri()+"?mode=ro",uri=True,timeout=3)
    c.execute("PRAGMA query_only=ON");c.row_factory=sqlite3.Row
    kind=inp.get("kind","all")
    if inp["op"]=="search":
        stems=words(inp["query"])
        if not stems: return {"matches":[]}
        hits=[]
        for k,rows in [("note",note_rows(c) if kind in ("all","note") else []),("document",doc_rows(c) if kind in ("all","document") else [])]:
            for r in rows:
                t=(r["search_text"] or plain(r["content"])) if k=="note" else r["content"]
                t=t or "";body=t.lower();title=(r["title"] or "").lower()
                present=[w for w in stems if w in body or w in title]
                if not present:continue
                score=sum(4*(w in title)+min(body.count(w),4) for w in present)+5*len(present)
                pos=next((body.find(w) for w in present if w in body),0)
                hit=public(r,k,t,max(0,pos-250))
                hits.append((score,hit))
        hits.sort(key=lambda i:-i[0])
        return {"matches":[h for _,h in hits[:inp["topK"]]]}
    if inp["op"]=="read":
        rows=note_rows(c,inp["id"]) if kind=="note" else doc_rows(c,inp["id"])
        for r in rows:
            if r["id"]!=inp["id"]:continue
            t=(r["search_text"] or plain(r["content"])) if kind=="note" else r["content"]
            offset=inp["offset"];size=inp["limit"]
            out=public(r,kind,t,offset,size)
            out["nextOffset"]=offset+size if len(t)>offset+size else None
            return out
        return None
    raise ValueError("unknown operation")
if __name__=="__main__":
    try: print(json.dumps(main(),ensure_ascii=False))
    except Exception: print(json.dumps({"error":"TaskFlow knowledge storage unavailable"}));sys.exit(1)
