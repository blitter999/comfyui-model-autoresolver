# ComfyUI Model Auto-Resolver

Estensione sperimentale per ComfyUI che prova a risolvere e scaricare
**lato server** i modelli segnalati come "mancanti" nel pannello
*Workflow Overview*, quando non sono presenti nel database curato di
ComfyUI-Manager.

## Perché serve

Il pannello "Workflow Overview → Missing Models" di ComfyUI mostra
nome file e size, ma il link 🔗 apre il file su HuggingFace **nel
browser** (download sul tuo PC), non dentro il container Docker dove
gira ComfyUI.

**Come funziona davvero il link 🔗**: ComfyUI (dalla versione con
supporto template model-metadata) embedda i metadati dei modelli
richiesti direttamente nel workflow JSON, dentro `properties.models`
di ogni nodo:
```json
"properties": {
  "models": [
    {
      "name": "wan_2.1_vae.safetensors",
      "url": "https://huggingface.co/.../wan_2.1_vae.safetensors?download=true",
      "hash": "2f...",
      "hash_type": "SHA256",
      "directory": "vae"
    }
  ]
}
```
Questa estensione legge **esattamente questi dati** (stessa fonte del
link 🔗, non una ricerca separata) e scarica **dentro il container**
usando l'URL e la cartella già specificati nel workflow — nessuna
ambiguità, nessun bisogno di indovinare.

Per i (pochi) file che non hanno questi metadati embeddati — workflow
vecchi, o custom node/LoRA community non aggiornati — resta un
fallback secondario che cerca su HuggingFace via euristica, con
whitelist di publisher fidati e conferma manuale per tutto il resto.

## Installazione

```bash
docker exec -it <nome_container> bash
cd /root/ComfyUI/custom_nodes
git clone <questo repo> comfyui-model-autoresolver
# oppure copia manualmente la cartella
```

Se il tuo `docker-compose.yml` monta `custom_nodes` come volume
persistente (consigliato), puoi anche solo copiare la cartella
`comfyui-model-autoresolver/` lì dentro dall'host, senza entrare nel
container.

Riavvia ComfyUI (dalla UI del Manager: **Restart**, oppure
`docker restart <nome_container>`).

Dopo il riavvio comparirà un pulsante **"🔎 Auto-resolve models"**
nella barra in alto della UI di ComfyUI.

## Uso

1. Apri il workflow che ha modelli mancanti (quello con gli errori nel
   pannello Workflow Overview)
2. Clicca "🔎 Auto-resolve models" nella barra in alto a destra
3. Nella sezione **"📋 Trovati nel workflow"** vedrai automaticamente
   tutti i modelli con metadati embeddati (badge blu "dal workflow"),
   con cartella di destinazione già corretta — clicca "Scarica nel
   container" per ciascuno. Nessuna ricerca necessaria.
4. Se un file non compare lì (nessun metadato embeddato nel workflow,
   caso di LoRA/nodi community), usa la sezione sottostante
   **"🌐 Ricerca manuale (fallback)"**: incolla il nome file e clicca
   "Cerca su HuggingFace". Per questi risultati:
   - **badge verde "match fidato"** → trovato su un publisher fidato
     in modo univoco, download diretto con un click
   - **badge arancione "N candidati"** → più risultati o non fidato,
     scegli tu dal menu a tendina o verifica manualmente prima
   - **badge rosso "nessun match"** → va cercato e scaricato a mano
5. In entrambi i casi il download avviene **nel container**, con
   barra di progresso, e finisce in `models/<cartella>/<filename>`.
   Se il file esiste già, lo salta automaticamente.

## Whitelist publisher fidati

Modificabile in `resolver.py`, variabile `TRUSTED_ORGS`. Di default:
`comfyanonymous`, `Comfy-Org`, `lightx2v`, `Qwen`, `black-forest-labs`,
`stabilityai`, `city96`, `Kijai`, `ModelTC`.

## Limiti noti

- **La ricerca è euristica**: HuggingFace non offre una vera API di
  "ricerca per nome file dentro i repository", quindi il matching si
  basa su ricerca per nome modello + verifica dei file del repo. Nomi
  molto generici possono dare risultati scarsi o assenti.
- **Non copre CivitAI**: al momento cerca solo su HuggingFace. Molti
  LoRA "custom/community" (come `QWEN_EDIT_ACTION_V1` nell'esempio)
  potrebbero essere solo su CivitAI o repo minori — in quel caso va
  ancora fatto a mano.
- **Nessun resume automatico**: se il download di un file grande (es.
  30-40GB) si interrompe, va rilanciato da capo (il file `.part`
  parziale viene sovrascritto, non ripreso). Per file molto grandi con
  connessioni instabili, il download manuale via `wget -c` o
  `aria2c -x8 -s8 -c` resta più robusto.
- **Nessuna verifica di checksum/hash**: il download non verifica
  l'integrità del file scaricato. Consigliato controllare manualmente
  per modelli critici.

## Sicurezza

Il matching "fidato e univoco" scarica automaticamente senza
conferma — è pensato per essere prudente, ma resta un download
automatico da internet dentro il tuo container. Se preferisci zero
automatismo, ignora il pulsante di download rapido e usa sempre il
menu a tendina per scegliere/verificare manualmente ogni fonte prima
di scaricare.
