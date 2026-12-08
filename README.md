# MAISON NOIRE — réservation

Site one-page responsive pour un barbier à domicile, avec disponibilité calculée côté serveur, vérification Cloudflare Turnstile, limitation des SMS et notifications Twilio.

Les icônes de l’interface sont des SVG en ligne à traits fins (épaisseur 1,5), sans emoji ni pictogramme Unicode.

## Prérequis

- Node.js 18 ou plus récent
- Un compte Cloudflare Turnstile pour autoriser les réservations
- Un compte Twilio et un numéro Twilio compatible SMS pour activer les notifications

## Lancer le site

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

Ouvrir ensuite <http://localhost:3000>. Remplacez d'abord les deux valeurs Turnstile du fichier `.env` avec les clés du widget Cloudflare associé à votre domaine. Sans elles, le serveur refuse les réservations et les SMS.

## Configurer Twilio

Dans la console Twilio, récupérer l’Account SID, l’Auth Token et le numéro Twilio expéditeur compatible SMS. Remplacer les exemples dans `.env` :

```dotenv
TWILIO_ACCOUNT_SID=AC...
TWILIO_AUTH_TOKEN=...
TWILIO_PHONE_NUMBER=+1...
BARBER_PHONE=+33...
BUSINESS_NAME=MAISON NOIRE
TURNSTILE_SITE_KEY=...
TURNSTILE_SECRET_KEY=...
TURNSTILE_ALLOWED_HOSTNAME=example.com
```

`BARBER_PHONE` est le numéro du coiffeur qui reçoit l’alerte. Les numéros doivent être au format international E.164 (par exemple `+33612345678`). Redémarrer le serveur après toute modification de `.env`. Ne jamais publier le fichier `.env` ni placer ces secrets dans `public/` ou dans le code JavaScript du navigateur.

En mode d’essai Twilio, les numéros destinataires doivent généralement être vérifiés dans la console Twilio. Les exigences d’enregistrement des expéditeurs dépendent du pays et du type de numéro.

## Protection et validation

- Turnstile est affiché avant activation du bouton. Le serveur vérifie le jeton à usage unique auprès de Cloudflare, contrôle l’action `booking` lorsqu’elle est renvoyée et, si `TURNSTILE_ALLOWED_HOSTNAME` est défini, vérifie aussi le nom d’hôte. Seule la clé publique du widget est renvoyée au navigateur ; le secret reste côté serveur.
- Les données du formulaire sont normalisées et validées côté serveur. Les téléphones sont normalisés puis contrôlés au format E.164. Le nom et l’adresse n’acceptent pas de balisage HTML ; les réponses sont affichées comme texte et non injectées dans le DOM.
- Avec Twilio configuré, le serveur limite à deux tentatives d’envoi de SMS par heure, par IP et par numéro destinataire. Les compteurs sont conservés dans `data/sms-attempts.json`; les identifiants IP/téléphone du journal sont hachés et les entrées expirées sont purgées à la prochaine tentative. Les tentatives sont comptabilisées avant l’appel à Twilio, même si le fournisseur échoue.
- Une limite générale supplémentaire bloque après cinq soumissions par IP en quinze minutes. Les créneaux occupés sont revérifiés et le contrôle des chevauchements est refait au moment d’écrire la réservation.
- Des en-têtes CSP, anti-framing, anti-MIME-sniffing et de politique de référent sont appliqués par le serveur.

## Fonctionnement

- Les créneaux sont ouverts du mardi au vendredi de 09 h à 19 h et le samedi de 10 h à 17 h, à intervalles de 30 minutes ; le dimanche et le lundi sont fermés.
- Les créneaux déjà réservés et les chevauchements de durée sont retirés par l’API avant affichage puis revérifiés lors de la réservation.
- Les réservations sont enregistrées dans `data/reservations.json` (créé au premier rendez-vous) et ce fichier est ignoré par Git.
- Le serveur tente d'envoyer un SMS de confirmation au client et une alerte au coiffeur. Une réservation reste enregistrée même si Twilio est momentanément indisponible ; l’interface le signale. Les SMS sont désactivés si les identifiants Twilio ne sont pas fournis.

## Personnalisation avant mise en production

Remplacer les photographies Unsplash et les liens sociaux de démonstration dans `public/index.html` / `public/styles.css`, vérifier la zone de déplacement et les horaires, et ajouter les vraies mentions légales. Le champ d’adresse est prêt pour une intégration Google Places (`autocomplete="street-address"`), mais aucune clé Google n’est requise pour le fonctionnement actuel.

Le stockage JSON et le compteur de limitation local conviennent à une démonstration ou à un petit déploiement mono-instance. Pour un déploiement multi-instance, migrer les réservations et le journal de quotas vers une base transactionnelle et un stockage partagé/atomique, et remplacer le compteur express en mémoire par un store partagé. Derrière un reverse proxy, ne configurez `trust proxy` qu'avec les adresses exactes de vos proxies. Configurer également HTTPS et remplacer les valeurs d’exemple avant publication.
