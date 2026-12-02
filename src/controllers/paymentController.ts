
import { Request, Response } from "express";
import { prisma } from "../prisma/client";
import { randomBytes, createHmac,
  timingSafeEqual, } from "crypto";
import { MercadoPagoConfig, Payment } from "mercadopago";
import { encryptToken, decryptToken } from "../utils/encryption";

const refreshMercadoPagoToken = async (connection: any) => {
  const refreshToken = decryptToken(connection.refreshToken);

  const response = await fetch(
    "https://api.mercadopago.com/oauth/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: process.env.MP_CLIENT_ID,
        client_secret: process.env.MP_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    }
  );

  const data = await response.json();

  if (
    !response.ok ||
    !data.access_token ||
    !data.refresh_token ||
    !data.expires_in
  ) {
    throw new Error("Não foi possível renovar os tokens do Mercado Pago.");
  }

  const expiresAt = new Date(
    Date.now() + Number(data.expires_in) * 1000
  );

  const updatedConnection = await prisma.mercadoPagoConnection.update({
    where: {
      id: connection.id,
    },
    data: {
      accessToken: encryptToken(data.access_token),
      refreshToken: encryptToken(data.refresh_token),
      expiresAt,
    },
  });

  return decryptToken(updatedConnection.accessToken);
};

const validateWebhookSignature = (
  xSignature: string,
  xRequestId: string,
  dataId: string
): boolean => {
  const secret = process.env.MP_WEBHOOK_SECRET;

  if (!secret) {
    throw new Error("MP_WEBHOOK_SECRET não configurada.");
  }

  const parts = xSignature.split(",");

  const ts = parts.find((part) =>
    part.trim().startsWith("ts=")
  )?.trim().slice(3);

  const hash = parts.find((part) =>
    part.trim().startsWith("v1=")
  )?.trim().slice(3);

  if (!ts || !hash) return false;

  const manifestParts: string[] = [];

if (dataId) {
  manifestParts.push(`id:${dataId.toLowerCase()}`);
}

if (xRequestId) {
  manifestParts.push(`request-id:${xRequestId}`);
}

manifestParts.push(`ts:${ts}`);

const manifest = `${manifestParts.join(";")};`;

  const expectedHash = createHmac("sha256", secret)
    .update(manifest)
    .digest("hex");

  const receivedBuffer = Buffer.from(hash, "hex");
  const expectedBuffer = Buffer.from(expectedHash, "hex");

  if (receivedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return timingSafeEqual(receivedBuffer, expectedBuffer);
};

export const mercadoPagoWebhook = async (
  req: Request,
  res: Response
) => {
  try {

    console.log("WEBHOOK RECEBIDO NA LAURS");

    const xSignature = req.get("x-signature");
    const xRequestId = req.get("x-request-id");
    const dataId = req.query["data.id"];

    if (!xSignature || typeof dataId !== "string") {
      return res.status(400).json({
        message: "Dados da notificação inválidos.",
      });
    }

      if (!xRequestId) {
      return res.status(400).json({
        message: "Identificador da requisição não informado.",
      });
    }

    const isValid = validateWebhookSignature(
      xSignature,
      xRequestId,
      dataId
    );

console.log("Resultado da validação da assinatura:", isValid);

    if (!isValid) {
      return res.status(401).json({
        message: "Assinatura do Webhook inválida.",
      });
    }

      const paymentRecord = await prisma.payment.findUnique({
      where: {
        mpPaymentId: dataId,
      },
      include: {
        order: {
          include: {
            store: {
              include: {
                mercadoPagoConnection: true,
              },
            },
          },
        },
      },
    });

    if (!paymentRecord) {
      console.error("Pagamento ainda não encontrado na Laurs:", dataId);
      return res.sendStatus(500);
    }



       const connection =
          paymentRecord.order.store.mercadoPagoConnection;

        if (!connection) {
          console.error("Conexão do vendedor não encontrada.");
          return res.sendStatus(500);
        }

        let accessToken = decryptToken(connection.accessToken);

        const refreshThreshold = 5 * 60 * 1000;

        if (
          connection.expiresAt.getTime() <=
          Date.now() + refreshThreshold
        ) {
          accessToken = await refreshMercadoPagoToken(connection);
        }

              const mpResponse = await fetch(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(dataId)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
        }
      );

          if (!mpResponse.ok) {
            console.error(
              "Erro ao consultar pagamento no Mercado Pago:",
              mpResponse.status
            );

            return res.sendStatus(502);
          }

          const mercadoPagoData = await mpResponse.json();

          if (
            String(mercadoPagoData.id) !== dataId ||
            mercadoPagoData.external_reference !== paymentRecord.orderId
          ) {
            console.error(
              "O pagamento consultado não corresponde ao pedido da Laurs."
            );

            return res.sendStatus(200);
          }

        const receivedAmount = Number(
          mercadoPagoData.transaction_amount
        );

        if (
          !Number.isFinite(receivedAmount) ||
          Math.round(receivedAmount * 100) !==
            Math.round(paymentRecord.amount * 100) ||
          mercadoPagoData.currency_id !== "BRL"
        ) {
          console.error(
            "Valor ou moeda do pagamento não correspondem ao pedido:",
            paymentRecord.orderId
          );

          return res.sendStatus(200);
        }

          
        const paymentStatus = mercadoPagoData.status;

        console.log("Status recebido do Mercado Pago:", paymentStatus);

         await prisma.payment.update({
          where: {
            id: paymentRecord.id,
          },
          data: {
            status: paymentStatus,
          },
        });


        
            if (
          paymentRecord.order.status === "CANCELLED" ||
          (paymentRecord.order.expiresAt &&
            paymentRecord.order.expiresAt.getTime() <= Date.now())
        ) {
          console.error(
            "Pagamento recebido para um pedido cancelado ou expirado:",
            paymentRecord.orderId
          );

          if (paymentStatus === "approved") {
            await prisma.order.update({
              where: {
                id: paymentRecord.orderId,
              },
              data: {
                paymentStatus: "APPROVED_LATE",
              },
            });
          }

          return res.sendStatus(200);
        }

         if (paymentStatus === "approved") {
          await prisma.order.update({
            where: {
              id: paymentRecord.orderId,
            },
            data: {
              paymentStatus: "APPROVED",
            },
          });
        }
         
        return res.sendStatus(200);

        


      } catch (error) {
        console.error("Erro ao validar Webhook:", error);

        return res.sendStatus(500);
      }
    };

    export const connectMercadoPago = async (
      req: Request,
      res: Response
    ) => {
      try {

            const clientId = process.env.MP_CLIENT_ID;
        const redirectUri = process.env.MP_REDIRECT_URI;

        if (!clientId || !redirectUri) {
        return res.status(500).json({
            message: "Credenciais do Mercado Pago não configuradas.",
        });
        }

        const userId = (req as any).userId;

    const store = await prisma.store.findUnique({
      where: { ownerId: userId },
    });

    if (!store) {
      return res.status(404).json({
        message: "Você precisa ter uma loja cadastrada para conectar o Mercado Pago.",
      });
    }

    const state = randomBytes(32).toString("hex");

    await prisma.mercadoPagoOAuthState.create({
      data: {
        state,
        storeId: store.id,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });
 

    const authUrl = new URL(
      "https://auth.mercadopago.com.br/authorization"
    );

    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("platform_id", "mp");
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", "offline_access write");
    authUrl.searchParams.set("state", state);
    


    return res.json({url: authUrl.toString(),

    });

  } catch (error) {
    console.error("Erro ao conectar Mercado Pago:", error);

    return res.status(500).json({
      message: "Erro ao iniciar conexão com Mercado Pago.",
    });
  }
};


    export const mercadoPagoCallback = async (
      req: Request,
      res: Response
    ) => {
      try {
        const code = req.query.code;
        const state = req.query.state;

    if (!code || typeof code !== "string") {
      return res.status(400).json({
        message: "Código de autorização não recebido.",
      });
    }

    if (!state || typeof state !== "string") {
      return res.status(400).json({
        message: "State não recebido ou inválido.",
      });
    }

    const oauthState = await prisma.mercadoPagoOAuthState.findUnique({
    where: { state },
    });

    if (!oauthState) {
    return res.status(400).json({
        message: "Tentativa de autorização não encontrada.",
    });
    }

    const consumedState = await prisma.mercadoPagoOAuthState.deleteMany({
    where: {
        id: oauthState.id,
        expiresAt: {
        gt: new Date(),
       },
    },
    }); 

    if (consumedState.count !== 1) {
    return res.status(400).json({
        message: "State expirado ou já utilizado. Tente novamente.",
    });
    }

    const clientId = process.env.MP_CLIENT_ID;
    const clientSecret = process.env.MP_CLIENT_SECRET;
    const redirectUri = process.env.MP_REDIRECT_URI;

    if (!clientId || !clientSecret || !redirectUri) {
    return res.status(500).json({
        message: "Credenciais do Mercado Pago não configuradas.",
    });
}
    
        const tokenResponse = await fetch(
      "https://api.mercadopago.com/oauth/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
        }),
      }
    );

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok) {
      console.error(
        "Erro na troca OAuth. Status:",
        tokenResponse.status
      );
    
      return res.status(400).json({
        message: "Não foi possível conectar a conta do Mercado Pago.",
      });
    }

    if (
      !tokenData.access_token ||
      !tokenData.refresh_token ||
      !tokenData.user_id ||
      !tokenData.expires_in ||
      !tokenData.public_key
    ) {
      return res.status(400).json({
        message: "Resposta inválida recebida do Mercado Pago.",
      });
    }

    const encryptedAccessToken = encryptToken(tokenData.access_token);
    const encryptedRefreshToken = encryptToken(tokenData.refresh_token);

    const expiresAt = new Date(
      Date.now() + Number(tokenData.expires_in) * 1000
    );

    await prisma.mercadoPagoConnection.upsert({
      where: {
        storeId: oauthState.storeId,
      },
      update: {
        mpUserId: String(tokenData.user_id),
        publicKey: String(tokenData.public_key),
        accessToken: encryptedAccessToken,
        refreshToken: encryptedRefreshToken,
        expiresAt,
      },
      create: {
        storeId: oauthState.storeId,
        mpUserId: String(tokenData.user_id),
        publicKey: String(tokenData.public_key),
        accessToken: encryptedAccessToken,
        refreshToken: encryptedRefreshToken,
        expiresAt,
      },
    });

    return res.status(200).json({
      message: "Conta do Mercado Pago conectada com sucesso!",
    });

      } catch (error) {
    console.error("Erro no callback Mercado Pago:", error);

    return res.status(500).json({
      message: "Erro ao processar autorização.",
    });
  }
};




export const createPayment = async (
  req: Request,
  res: Response
) => {
  try {

        const userId = (req as any).userId;
    const { orderId } = req.body;

    if (!orderId || typeof orderId !== "string") {
      return res.status(400).json({
        message: "ID do pedido inválido.",
      });
    }

        const order = await prisma.order.findFirst({
      where: {
        id: orderId,
        userId,
      },
      include: {
      store: {
        include: {
          mercadoPagoConnection: true,
        },
      },
      items: true,
      user: {
        select: {
          email: true,
              cpf: true,
      },
      },
    },
    });

    if (!order) {
      return res.status(404).json({
        message: "Pedido não encontrado.",
      });
    }

      if (
    order.status !== "PENDING" ||
    order.paymentStatus !== "PENDING"
  ) {
    return res.status(400).json({
      message: "Este pedido não está disponível para pagamento.",
    });
  }

    if (order.expiresAt && order.expiresAt <= new Date()) {
    return res.status(400).json({
      message: "O prazo para pagamento deste pedido expirou.",
    });
  }

    if (!order.user.email) {
    return res.status(400).json({
      message: "O comprador não possui um e-mail cadastrado.",
    });
  }

    if (!order.user.cpf) {
    return res.status(400).json({
      message: "O comprador precisa cadastrar um CPF para pagar via Pix.",
    });
  }

   const amount = Number(order.total.toFixed(2));

   const cpfComprador = order.user.cpf.replace(/\D/g, "");

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        message: "Valor do pedido inválido.",
      });
    }
   
    const applicationFee = Number((amount * 0.03).toFixed(2));

    const connection = order.store.mercadoPagoConnection;

    if (!connection) {
      return res.status(400).json({
        message: "Conexão com o Mercado Pago não encontrada.",
      });
    }

  let accessToken = decryptToken(connection.accessToken);

  const refreshThreshold = 5 * 60 * 1000;

    if (
      connection.expiresAt.getTime() <=
      Date.now() + refreshThreshold
    ) {
      accessToken = await refreshMercadoPagoToken(connection);
    }

   let paymentRecord = await prisma.payment.findFirst({
      where: {
        orderId: order.id,
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    if (paymentRecord) {
      const previousStatus = paymentRecord.status.toLowerCase();

      if (previousStatus === "approved") {
        return res.status(400).json({
          message: "Este pedido já possui um pagamento aprovado.",
        });
      }

      if (
        previousStatus === "rejected" ||
        previousStatus === "cancelled"
      ) {
        paymentRecord = null;
      } else if (
        !["pending", "in_process"].includes(previousStatus)
      ) {
        return res.status(409).json({
          message: "O pagamento anterior precisa ser verificado.",
        });
      }
    }

    if (
      paymentRecord?.pixQrCode &&
      paymentRecord.pixQrCodeBase64
    ) {
      return res.status(200).json({
        message: "Pagamento Pix já existente.",
        payment: {
          id: paymentRecord.id,
          status: paymentRecord.status,
          amount: paymentRecord.amount,
          pixQrCode: paymentRecord.pixQrCode,
          pixQrCodeBase64: paymentRecord.pixQrCodeBase64,
          pixTicketUrl: paymentRecord.pixTicketUrl,
        },
      });
    }

    if (!paymentRecord) {
      paymentRecord = await prisma.payment.create({
        data: {
          orderId: order.id,
          amount,
          status: "PENDING",
          paymentMethod: "pix",
          idempotencyKey: randomBytes(16).toString("hex"),
        },
      });
    }

    const paymentIdempotencyKey =
      paymentRecord.idempotencyKey || randomBytes(16).toString("hex");

    if (!paymentRecord.idempotencyKey) {
      paymentRecord = await prisma.payment.update({
        where: {
          id: paymentRecord.id,
        },
        data: {
          idempotencyKey: paymentIdempotencyKey,
        },
      });
    }

  const client = new MercadoPagoConfig({
    accessToken,
  });

  const payment = new Payment(client);

  const mercadoPagoResponse = await payment.create({
  body: {
    transaction_amount: amount,
    description: `Pedido Laurs ${order.id}`,
    external_reference: order.id,
    payment_method_id: "pix",
    application_fee: applicationFee,
    payer: {
      email: order.user.email,
      identification: {
        type: "CPF",
        number: cpfComprador,
      },
    },
  },
 requestOptions: {
  idempotencyKey: paymentIdempotencyKey,
},
});


const transactionData =
  mercadoPagoResponse.point_of_interaction?.transaction_data;

if (
  !mercadoPagoResponse.id ||
  !transactionData?.qr_code ||
  !transactionData?.qr_code_base64
) {
  throw new Error("O Mercado Pago não retornou os dados do Pix.");
}

const updatedPayment = await prisma.payment.update({
  where: {
    id: paymentRecord.id,
  },
  data: {
    mpPaymentId: String(mercadoPagoResponse.id),
    status: mercadoPagoResponse.status || "PENDING",
    pixQrCode: transactionData.qr_code,
    pixQrCodeBase64: transactionData.qr_code_base64,
    pixTicketUrl: transactionData.ticket_url || null,
  },
});

return res.status(201).json({
  message: "Pagamento Pix criado com sucesso.",
  payment: {
    id: updatedPayment.id,
    status: updatedPayment.status,
    amount: updatedPayment.amount,
    pixQrCode: updatedPayment.pixQrCode,
    pixQrCodeBase64: updatedPayment.pixQrCodeBase64,
    pixTicketUrl: updatedPayment.pixTicketUrl,
  },
});

  } catch (error) {
    console.error("Erro ao criar pagamento:", error);

    return res.status(500).json({
      message: "Erro ao criar pagamento.",
    });
  }
};

export const getMercadoPagoStatus = async (
  req: Request,
  res: Response
) => {
  try {
    const userId = (req as any).userId;

    const store = await prisma.store.findUnique({
      where: { ownerId: userId },
      select: { id: true },
    });

    if (!store) {
      return res.status(200).json({
        connected: false,
      });
    }

    const connection =
      await prisma.mercadoPagoConnection.findUnique({
        where: { storeId: store.id },
        select: { id: true },
      });

    return res.status(200).json({
      connected: Boolean(connection),
    });
  } catch (error) {
    console.error("Erro ao consultar conexão Mercado Pago:", error);

    return res.status(500).json({
      message: "Não foi possível consultar a conexão.",
    });
  }
};