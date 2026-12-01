import { Request, Response } from "express";
import { prisma } from "../prisma/client";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";


const validarCPF = (cpf: string): boolean => {
  const numeros = cpf.replace(/\D/g, "");

  if (numeros.length !== 11) return false;

  if (/^(\d)\1{10}$/.test(numeros)) return false;

  let soma = 0;

  for (let i = 0; i < 9; i++) {
    soma += Number(numeros[i]) * (10 - i);
  }

  let resto = (soma * 10) % 11;
  const primeiroDigito = resto === 10 ? 0 : resto;

  if (primeiroDigito !== Number(numeros[9])) return false;

  soma = 0;

  for (let i = 0; i < 10; i++) {
    soma += Number(numeros[i]) * (11 - i);
  }

  resto = (soma * 10) % 11;
  const segundoDigito = resto === 10 ? 0 : resto;

  return segundoDigito === Number(numeros[10]);
};


export const register = async (req: Request, res: Response) => {
  try {
    const { name, email, password, cpf } = req.body;


    if (!name || !email || !password || !cpf) {
  return res.status(400).json({
    error: "Nome, e-mail, senha e CPF são obrigatórios",
  });
}
   const cpfLimpo = cpf.replace(/\D/g, "");

  if (!cpf) {
    return res.status(400).json({
      error: "O CPF é obrigatório",
    });
  }

  if (!validarCPF(cpfLimpo)) {
  return res.status(400).json({
    error: "CPF inválido.",
    });
  }

  if (!email.includes("@")) {
    return res.status(400).json({
      error: "Digite um e-mail válido",
    });
  }

    if (password.length < 8) {
  return res.status(400).json({
    error: "A senha deve ter pelo menos 8 caracteres",
  });
}

    const userExists = await prisma.user.findUnique({
      where: {
        email,
      },
        });

    const cpfExists = await prisma.user.findFirst({
      where: {
        cpf: cpfLimpo,
      },
    });

    if (cpfExists) {
      return res.status(400).json({
        error: "Este CPF já está cadastrado.",
      });
    }

        

    if (userExists) {
      return res.status(400).json({
        error: "Usuário já existe",
      });
    }

    

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await prisma.user.create({
      data: {
        name,
        email,
        cpf: cpfLimpo,
        password: hashedPassword,
      },
    });

   return res.status(201).json({
  user: {
    id: user.id,
    name: user.name,
    email: user.email,
    createdAt: user.createdAt,
  },
});
  } catch (error) {
  console.log(error);

  return res.status(500).json({
    error: "Erro no registro",
  });
}
};

export const login = async (req: Request, res: Response) => {


  try {
    const { email, password } = req.body;



    const user = await prisma.user.findUnique({
      where: {
        email,
      },
    });


    if (!user) {
      return res.status(400).json({
         error: "E-mail ou senha inválidos",
      });
    }

    const passwordMatch = await bcrypt.compare(
      password,
      user.password
    );


    if (!passwordMatch) {
      return res.status(400).json({
         error: "E-mail ou senha inválidos",
      });
    }


    const token = jwt.sign(
      {
        id: user.id,
        role: user.role,
      },
      process.env.JWT_SECRET as string,
      {
        expiresIn: "7d",
      }
    );


    return res.json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        createdAt: user.createdAt,
        role: user.role,
      },
      token,
    });

  } catch (error) {
    console.error("❌ ERRO LOGIN:", error);

    return res.status(500).json({
      error: "Erro no login",
    });
  }
};
export const getAllUsers = async (
  req: Request,
  res: Response
) => {
  try {
    const users = await prisma.user.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
      },
    });

    return res.json(users);
  } catch (error) {

    return res.status(500).json({
      error: "Erro ao buscar usuários",
    });
  }
};