import unittest
from unittest.mock import patch
from types import SimpleNamespace as NS
from email.message import Message
import threading
import model_console as ic


class LocalTests(unittest.TestCase):
    def setUp(self):
        h = Message()
        for k,v in {"Host":"127.0.0.1:8080","Sec-Fetch-Site":"same-origin","Sec-Fetch-Mode":"cors",
                    "Sec-Fetch-Dest":"empty","Referer":"http://127.0.0.1:8080/"}.items():
            h[k] = v
        self.r = NS(headers=h,command="GET",path="/api/state/stream",client_address=("127.0.0.1",40101),
                    server=NS(server_address=("127.0.0.1",8080)))

    def test_scope(self):
        with patch.object(ic,'local_owner',return_value=True):
            self.assertTrue(ic.console(self.r))
            for route in ['/metrics','/v1/models','/status','/api/state/stream/extra']:
                self.r.path=route
                self.assertFalse(ic.console(self.r))
            self.r.path="/v1/chat/completions"
            self.r.command="POST"
            self.assertFalse(ic.console(self.r))
            self.r.headers["Origin"]="http://127.0.0.1:8080"
            self.r.headers["Content-Type"]="application/json"
            self.assertTrue(ic.console(self.r))
            self.r.headers["X-Forwarded-For"]="127.0.0.1"
            self.assertFalse(ic.console(self.r))

    def test_deny(self):
        with patch.object(ic,'local_owner',return_value=False):
            self.assertFalse(ic.console(self.r))
        with patch.object(ic,'local_owner',return_value=True):
            for k in ["Sec-Fetch-Site","Host","Origin","Referer","Sec-Fetch-Dest"]:
                h=self.r.headers
                old=h.get(k)
                del h[k]
                h[k]='invalid'
                self.assertFalse(ic.console(self.r))
                del h[k]
                if old is not None:h[k]=old

    def test_rates(self):
        svc=NS(status_lock=threading.Lock(),history=[dict(time=1,prompt_tokens=120,reused=20,prompt_ms=500,
            decode_tok_s=15.1,ttft_s=.55)],status=dict(busy=True,tail="private",prompt_tokens=120),
            live_reqs={},loaded=lambda:True,loading=False,engine=NS(),model='local-model-a',
            slot_stats=lambda:dict(queue_depth=0,active=1),_tok_s=lambda:13,_prefill_tok_s_mean=lambda:153)
        a=ic.sample(svc)
        self.assertEqual(a['last']['prefill'],200)
        self.assertEqual(a['prefill'],153)
        self.assertNotIn('private',str(a))
        svc.status['first_token']=1
        b=ic.sample(svc)
        self.assertEqual(b['decode'],13)
        self.assertIsNone(b['prefill'])
        svc.status['busy']=False
        self.assertEqual(ic.sample(svc)['state'],'idle')
        self.assertIsNone(ic.sample(svc)['decode'])


if __name__=='__main__':
    unittest.main()
