# Run Three Wishes yourself

One command puts all of it on a server of your own: virtax, sandbar, the workspace, and HTTPS. Nothing of it needs Fly,
or a domain.

```bash
curl -fsSL https://raw.githubusercontent.com/amit-ksh/three-wishes/main/install.sh | bash
```

It takes 10 to 20 minutes, most of it to build sandbar from its source, and ends with an address and an access code.

> **It takes the server over**: its virtualization, network rules, and an ssh key. Use a fresh one that you can throw away.

## The server

| | |
| - | - |
| System | Ubuntu 26.04, x86-64. Kernel 6.17 or later is what counts |
| Virtual machines | It has to let you start some: `/dev/kvm`. On a cloud this is called nested virtualization |
| Size | 4 vCPUs, 16 GB of memory. A task takes up to 1.5 GB while it runs |
| Disk | 100 GB |
| Open to everybody | port 443 |
| Open to you alone | port 22 |
| **Closed** | all else. The registry (5000) and virtax's API (7400) have no TLS |

`bash scripts/check-server.sh` says whether a server will do, and changes nothing.

### AWS

Types that can: M7i, M8i, C7i, C8i, R7i, R8i, and their `-flex` kinds. It is off until you ask for it. An
`m7i-flex.xlarge` costs about $4.60 a day in Virginia and $5.75 in Sydney (December 2026), and its disk a little more.

```bash
REGION=us-east-1
ME=$(curl -s https://checkip.amazonaws.com)
IMAGE=$(aws ec2 describe-images --region $REGION --owners 099720109477 \
  --filters 'Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-*-26.04-amd64-server-*' \
  --query 'sort_by(Images,&CreationDate)[-1].ImageId' --output text)
aws ec2 create-key-pair --region $REGION --key-name three-wishes --query KeyMaterial --output text >three-wishes.pem
chmod 600 three-wishes.pem
GROUP=$(aws ec2 create-security-group --region $REGION --group-name three-wishes --description "Three Wishes" --query GroupId --output text)
aws ec2 authorize-security-group-ingress --region $REGION --group-id $GROUP --protocol tcp --port 443 --cidr 0.0.0.0/0
aws ec2 authorize-security-group-ingress --region $REGION --group-id $GROUP --protocol tcp --port 22 --cidr $ME/32
aws ec2 run-instances --region $REGION --image-id $IMAGE --instance-type m7i-flex.xlarge --key-name three-wishes \
  --security-group-ids $GROUP --cpu-options NestedVirtualization=enabled \
  --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1 \
  --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=100,VolumeType=gp3}' \
  --query 'Instances[0].InstanceId' --output text
```

Then `ssh -i three-wishes.pem ubuntu@ADDRESS`, and the command at the top. Without an Elastic IP the server gets another
address each time it is stopped and started, and with it another name: run the command again with the new `DOMAIN`.

### Azure

Sizes that can, by Microsoft's pages: Dsv5, Dsv6 and Dasv6, among others. `Standard_D4s_v5` has 4 vCPUs and 16 GB. The
security type is set to Standard here, as Microsoft does not say that nested virtualization works with Trusted Launch.

```bash
ME=$(curl -s https://checkip.amazonaws.com)
az group create -n three-wishes -l eastus
az vm create -g three-wishes -n three-wishes --image Canonical:ubuntu-26_04-lts:server:latest --size Standard_D4s_v5 \
  --security-type Standard --os-disk-size-gb 100 --admin-username ubuntu --generate-ssh-keys \
  --public-ip-sku Standard --nsg-rule NONE
az network nsg rule create -g three-wishes --nsg-name three-wishesNSG -n https --priority 100 \
  --destination-port-ranges 443 --access Allow --protocol Tcp
az network nsg rule create -g three-wishes --nsg-name three-wishesNSG -n ssh --priority 110 \
  --destination-port-ranges 22 --source-address-prefixes $ME --access Allow --protocol Tcp
```

Then `ssh ubuntu@ADDRESS`, and the command at the top. Remove all of it with `az group delete -n three-wishes`.

### What was tried

The installer runs on every push on a fresh Ubuntu 26.04 machine of GitHub's, which is a virtual machine on Azure. A
server on AWS was set up with the same parts, one after the other. The `az` and `aws` commands above follow their
documentation and were not run as they stand.

## Settings

Put them before `bash`, as in `curl … | DOMAIN=work.example.com bash`. Run it again to change one: the tasks, the access
code and all you do not name stay as they are.

| | |
| - | - |
| `DOMAIN` | A name whose DNS leads to the server. Left out: a free one, such as `203-0-113-10.sslip.io` |
| `ACCESS_CODE` | What people type once to get in. Left out: one is made |
| `HOST_AI_PROVIDER`, `HOST_AI_KEY`, `HOST_AI_MODEL` | An AI that you pay for, for everybody with the code. The provider is `anthropic`, `openai`, `gemini`, `openrouter`, `fireworks` or `nebius`. Left out: people connect their own |
| `TURNS_PER_VISITOR`, `TURNS_PER_DAY` | Messages a day, 12 and 30. **With an AI that you pay for, this is what limits the bill**: one task can cost a dollar and more, by the model |
| `TASKS_AT_ONCE` | 4. Each may use three machines |
| `BOX_CLIENT_ID`, `BOX_CLIENT_SECRET` | Files from Box. Of an OAuth 2.0 app that may read and write files, with your address and a slash as its redirect URI, such as `https://work.example.com/` |
| `WORKOS_API_KEY` | Sign-in after the access code, by a code in a mail. Switch on Magic Auth in WorkOS |
| `DEEPGRAM_API_KEY`, `VOICE_MB_PER_DAY` | Speech to text, and how much of it a day for everybody together: 100 MB |
| `PINECONE_API_KEY` | Finds earlier tasks by their meaning. The index is made at its first use |

They are kept in `/etc/three-wishes.env`, for root alone. A key typed on a command line stays in the shell's history: put
a space before the line, or write it into that file and run the installer again.

## Look after it

```bash
docker logs -f three-wishes               # the workspace
tail -f ~/sandbar-cluster/gateway.log     # sandbar
. ~/sandbar-cluster/cluster.env; vx node list
sudo journalctl -u caddy -n 50            # HTTPS
```

- **Update:** run the command again.
- **Back up:** the volume `three-wishes-data` has the talks. The files of a task are in its machine.
- **Stop:** delete the server. That is also how it is removed.

## With the agent on Fly

The hackathon's set-up has the workspace on a Fly Sprite, and on the server the machines alone. See
[Put it online](README.md#put-it-online).

## On your own computer

Docker is enough, and nothing is taken over: see [Run it on your computer](README.md#run-it-on-your-computer).
